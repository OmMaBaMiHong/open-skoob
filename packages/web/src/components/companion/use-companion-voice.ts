import { useEffect, useRef, useState } from "react";
import { useGeneralAgent } from "../../hooks/use-general-agent";
import { useGeneralDraft } from "../../hooks/use-general-draft";
import { fetchRequestModel } from "../../lib/api";
import { sendGeneralMessage } from "../../lib/general-agent-api";
import { TERMINAL_RUN_STATUSES } from "../../lib/general-agent-contracts";
import { readThinkingChoice } from "../../lib/model-choice";
import { playProductionVoice, type ProductionVoiceSelection } from "../../lib/production-voice-templates-api";
import type { CompanionVoiceTransport } from "./companion-voice-transport";

type Phase = "idle" | "starting" | "listening" | "transcribing" | "waiting" | "speaking";
type Call = { capture?: AbortController; localeVoice?: ProductionVoiceSelection };
type Reply = {
  call: Call;
  sessionId: string;
  runId: string;
  messageId: string;
  offsets: Map<string, number>;
  queue: string[];
  speaking: boolean;
  done: boolean;
  controller: AbortController;
};

export function useCompanionVoice(transport: CompanionVoiceTransport | undefined, botId: string, voice?: ProductionVoiceSelection) {
  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState("");
  const [reply, setReply] = useState<Reply>();
  const call = useRef<Call>(undefined);
  const playback = useRef<Reply>(undefined);
  const sending = useRef(false);
  const acceptedMessage = useRef("");
  const { draft, state: input } = useGeneralDraft(null, { key: `companion-voice:${botId}`, retainSession: true, submit: async (input, signal) => {
    const receipt = await sendGeneralMessage(input, signal);
    acceptedMessage.current = receipt.messageId;
    return receipt;
  } });
  const { state, connection, error: connectionError } = useGeneralAgent(reply?.sessionId ?? null, { observeWhenHidden: true });

  useEffect(() => () => {
    call.current?.capture?.abort();
    playback.current?.controller.abort();
    call.current = playback.current = undefined;
  }, [draft, transport]);

  function clearReply() {
    playback.current?.controller.abort();
    playback.current = undefined;
    setReply(undefined);
  }

  function end() {
    call.current?.capture?.abort();
    call.current = undefined;
    clearReply();
    setPhase("idle");
  }

  async function send(current: Call, text?: string) {
    sending.current = true;
    setPhase("waiting");
    try {
      if (text !== undefined) draft.setText(text);
      const pending = draft.getSnapshot().pending;
      const model = pending ? null : await fetchRequestModel();
      if (call.current !== current) return;
      if (!pending && (!model?.service || !model.id)) throw new Error("请先选择一个已配置的模型");
      const receipt = await draft.send(pending ?? {
        model: { service: model!.service, model: model!.id },
        selectedSkillAssetIds: [], selectedAgentAssetIds: [],
        capabilityRefs: [{ kind: "soul-bot", id: botId }],
        creationStrategy: "fast", creationMode: "guided", thinking: readThinkingChoice() !== false,
      });
      if (call.current !== current) return;
      if (receipt.domainError) throw new Error(receipt.domainError);
      const next: Reply = { ...receipt, call: current, messageId: acceptedMessage.current,
        offsets: new Map(), queue: [], speaking: false, done: false, controller: new AbortController() };
      playback.current = next;
      setReply(next);
    } catch (cause) {
      if (call.current === current) {
        setError(cause instanceof Error ? cause.message : String(cause));
        end();
      }
    } finally { sending.current = false; }
  }

  async function listen(current: Call) {
    if (!transport || call.current !== current) return;
    const controller = new AbortController();
    current.capture = controller;
    setPhase("starting");
    try {
      while (call.current === current) {
        const text = (await transport.listen(controller.signal, () => {
          if (call.current === current) setPhase("listening");
        }, () => {
          if (call.current === current) setPhase("transcribing");
        })).trim();
        if (call.current !== current) return;
        // Some recognizers return punctuation for room noise. Pi accepts spoken text only.
        if (!/[\p{L}\p{N}]/u.test(text)) continue;
        current.capture = undefined;
        await send(current, text);
        return;
      }
    } catch (cause) {
      if (call.current === current) {
        setError(cause instanceof Error ? cause.message : String(cause));
        end();
      }
    }
  }

  const nextTurn = useRef(listen);
  nextTurn.current = listen;

  useEffect(() => {
    if (!reply || !transport || playback.current !== reply) return;
    if (connection === "error") {
      setError(connectionError ?? "语音回复连接中断，可从文字聊天查看");
      end();
      return;
    }
    if (state?.sessionId !== reply.sessionId) return;
    const status = state.runs[reply.runId]?.status;
    const userOrder = state.messages.find(message => message.messageId === reply.messageId)?.order;
    const finished = !!status && (TERMINAL_RUN_STATUSES.has(status) || status === "waiting_user");
    if (userOrder !== undefined) for (const message of state.messages) {
      if (message.runId !== reply.runId || message.role !== "assistant" || message.order <= userOrder ||
          message.presentation?.kind === "system") continue;
      const offset = reply.offsets.get(message.messageId) ?? 0;
      const text = message.parts.map(part => part.type === "text" ? part.text : "").join("\n").slice(offset);
      const complete = message.final || finished ? text : text.slice(0, (text.match(/^[\s\S]*[。！？；!?;\n]/u)?.[0].length ?? 0));
      if (!complete) continue;
      reply.offsets.set(message.messageId, offset + complete.length);
      for (const part of complete.match(/[^。！？；!?;\n]+[。！？；!?;]*/gu) ?? []) {
        const sentence = part.replace(/\[([^\]]+)\]\([^)]+\)/gu, "$1").replace(/[*_`#]/gu, "").trim();
        if (sentence) reply.queue.push(sentence);
      }
    }
    reply.done = finished;
    if (reply.speaking) return;
    reply.speaking = true;
    void (async () => {
      try {
        while (playback.current === reply && reply.queue.length) {
          const sentence = reply.queue.shift()!;
          setPhase("speaking");
          const { signal } = reply.controller;
          if (reply.call.localeVoice) await playProductionVoice(reply.call.localeVoice, sentence, signal);
          else await transport.speak(sentence, signal);
        }
      } catch (cause) {
        if (playback.current === reply) {
          setError(cause instanceof Error ? cause.message : String(cause));
          end();
        }
      } finally {
        reply.speaking = false;
        if (playback.current === reply) {
          if (reply.done) {
            clearReply();
            void nextTurn.current(reply.call);
          } else setPhase("waiting");
        }
      }
    })();
  }, [transport, reply, state, connection, connectionError]);

  function activate() {
    if (!transport) return;
    if (playback.current && call.current) {
      clearReply();
      void listen(call.current);
    } else if (call.current) {
      end();
    } else if (!sending.current) {
      setError("");
      const current = { localeVoice: voice };
      call.current = current;
      if (draft.getSnapshot().pending || draft.getSnapshot().text) void send(current);
      else void listen(current);
    }
  }

  return { phase, canInterrupt: Boolean(reply), error: error || input.error, sessionId: input.sessionId, activate, end };
}
