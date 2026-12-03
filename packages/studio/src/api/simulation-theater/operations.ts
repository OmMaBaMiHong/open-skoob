/** Existing theater domain operations shared by HTTP compatibility routes and General agent tools. */
import { randomUUID } from "node:crypto";
import { createLLMClient, type LLMClient } from "@skoob/core";
import { appendChatMessage, getChatSession, listChatMessages, type ChatMessageRecord, type ChatSessionRecord } from "@skoob/core/db";
import { isSafeBookId } from "../safety.js";
import { loadCast, pickCast } from "./cast.js";
import { generateGroupReplies, type HistoryLine, type ReplyStreamHandlers } from "./chat.js";
import { normalizeSimulationMaterial } from '@skoob/engine-contracts';
import { decideNextBeat, isRepeating, sceneGuard, sceneTurns } from "./coordinator.js";

const DELTA_FLUSH_MS = 60;
const HISTORY_LINES = 60;
export interface TheaterClients { client: LLMClient; streamingClient?: LLMClient; model: string }
export interface TheaterMessageProgress { messageId: string; senderId: string; senderName: string; content: string; final: boolean; aborted?: boolean; timestamp?: number }
export interface TheaterExecution {
  ownerId?: string; signal?: AbortSignal; clients?: TheaterClients; generalMessageId?: string; sourceRef?: string;
  onMessage?: (message: ChatMessageRecord) => Promise<void>;
  onMessageProgress?: (message: TheaterMessageProgress) => Promise<void>;
}
export interface TheaterChatInput { content?: string; senderName?: string; relay?: string; meta?: Record<string, unknown> }
export interface TheaterReplyInput { content?: string; memberNames?: unknown; groupName?: string; senderName?: string; userMode?: string; mentions?: unknown; max?: number }
export interface TheaterAutoplayInput { memberNames?: unknown; groupName?: string; turns?: number; goal?: string }
export interface TheaterOperationsOptions {
  root: string;
  loadCurrentProjectConfig: () => Promise<{ llm: Parameters<typeof createLLMClient>[0] & { model: string } }>;
  broadcast: (event: string, data: unknown) => void;
  sinkTheater?: (input: { readonly bookId: string; readonly runId: string; readonly trajectory: Record<string, unknown> }) => void;
  directorEvent?: (bookId: string, eventText: string) => Promise<"live" | "next">;
}
export interface TheaterOperationResult { status: 200 | 400 | 404 | 409 | 502; body: Record<string, unknown> }
const result = (body: Record<string, unknown>, status: TheaterOperationResult["status"] = 200): TheaterOperationResult => ({ body, status });
export function createSimulationTheaterOperations(options: TheaterOperationsOptions) {
  const { root, broadcast } = options;
  const BAD_BOOK = { error: { code: "INVALID_BOOK_ID", message: "bookId 非法" } } as const;
  /**
   * 模型客户端：普通的 + 逐字流用的（把 stream 强开）。
   *
   * 用户配的服务商多半没开流（默认 false），照原样调的话一个 delta 都不会
   * 有——聊天界面退化成「等几秒，整段砸下来」。不支持 SSE 的网关由 chat.ts
   * 里那次回退兜住。
   */
  const llmClients = async () => {
    const config = await options.loadCurrentProjectConfig();
    return {
      client: createLLMClient(config.llm),
      streamingClient: createLLMClient({ ...config.llm, stream: true }),
      model: config.llm.model,
    };
  };

  /**
   * 一个群的发言通道：逐字合批推送 + 落库 + 广播（回话与「自演一段」共用）。
   *
   * delta 按发言人分桶：串行生成时理论上同一时刻只有一个人在说，但换人那一刻
   * 缓冲里可能还压着上一个人的尾巴——不按人分会把两个人的话拼到一起。
   * 合批到 ~60ms 一发：模型一次吐一两个字，原样转发就是每秒几十个 SSE
   * 事件 × 每个在线用户。60ms 一批读起来仍然是「正在打字」。
   */
  const speakingChannel = (bookId: string, session: ChatSessionRecord, execution: TheaterExecution) => {
    const groupId = session.uid;
    let pending: { name: string; text: string } | null = null;
    let current: TheaterMessageProgress | undefined;
    // Reuse the channel's existing 60ms flush; serialize its optional persistent projection.
    let published = Promise.resolve();
    let publicationError: unknown;
    const publish = (message: TheaterMessageProgress) => {
      if (execution.onMessageProgress) published = published.then(() => execution.onMessageProgress!(message)).catch(error => { publicationError ??= error; });
    };
    const drain = async () => { await published; if (publicationError) throw publicationError; };
    let timer: ReturnType<typeof setTimeout> | null = null;
    const flushDeltas = (): void => {
      if (timer) { clearTimeout(timer); timer = null; }
      if (!pending) return;
      broadcast("theater:delta", { bookId, groupId, name: pending.name, text: pending.text });
      if (current) { current = { ...current, content: current.content + pending.text }; publish(current); }
      pending = null;
    };
    const handlers: ReplyStreamHandlers = {
      onSpeakerStart: (name, uid) => {
        if (execution.onMessageProgress) current = { messageId: `theater:${randomUUID()}`, senderId: uid || name, senderName: name, content: "", final: false };
        broadcast("theater:speaking", { bookId, groupId, name });
      },
      onDelta: (name, text) => {
        if (pending && pending.name !== name) flushDeltas();
        pending = { name, text: (pending?.text ?? "") + text };
        if (!timer) timer = setTimeout(flushDeltas, DELTA_FLUSH_MS);
      },
      onSpeakerAbort: (name) => {
        flushDeltas();
        // 撤掉临时气泡：这个人没说成，不能让「正在输入」一直挂着。
        broadcast("theater:speaking-end", { bookId, groupId, name });
        if (current) publish({ ...current, content: "", final: true, aborted: true });
      },
      onReply: async (reply) => {
        flushDeltas();
        // 先落库再推：刷新后这句话还在。
        const saved = await appendChatMessage({
          sessionId: session.id,
          senderKind: "agent",
          senderRef: reply.uid || reply.name,
          senderName: reply.name,
          content: reply.content,
          meta: { ...(current ? { generalMessageId: current.messageId } : {}),
            material: normalizeSimulationMaterial(reply.material, { dialogue: reply.content,
              character: { name: reply.name, ...(reply.uid ? { uid: reply.uid } : {}) },
              source: { bookId, ...(session.runId ? { runId: session.runId } : {}), ...(session.stage ? { stage: session.stage } : {}),
                ...(typeof session.chapter === 'number' ? { chapter: session.chapter } : {}) } }) },
        });
        if (current) publish({ ...current, content: reply.content, final: true, timestamp: Date.parse(saved.createdAt) || 0 });
        await drain();
        await execution.onMessage?.(saved);
        broadcast("theater:message", {
          bookId, groupId,
          message: liveMessage(saved),
        });
      },
    };
    return { handlers, flushDeltas, drain };
  };

  /** 场记留言（自演一段的收场说明等）：落库 + 推送。 */
  const postSceneNote = async (bookId: string, session: ChatSessionRecord, content: string, execution: TheaterExecution): Promise<void> => {
    const saved = await appendChatMessage({
      sessionId: session.id, senderKind: "system", senderName: "场记", content, meta: { sceneNote: true },
    }).catch(() => null);
    if (saved) { await execution.onMessage?.(saved); broadcast("theater:message", { bookId, groupId: session.uid, message: liveMessage(saved) }); }
  };

  /** 攒够一段就沉淀：角色在群里说过的话也是它的经历（一切产出沉淀为知识资产）。 */
  const sinkIfChunkDone = async (bookId: string, session: ChatSessionRecord, added: number): Promise<void> => {
    if (!options.sinkTheater || added <= 0) return;
    const all = await listChatMessages(session.id, { limit: 2000 }).catch(() => []);
    const chunk = theaterSinkChunk(all, added);
    if (chunk) options.sinkTheater({ bookId, runId: `theater-${session.uid}-${chunk.index}`, trajectory: { ...chunk.trajectory, theaterVisibility: session.kind } });
  };

  /** 正在自演的群（同一个群同一时刻只演一段）。 */
  const scenesRunning = new Set<number>();


  return {
    async chat(bookId: string, uid: string, body: TheaterChatInput, execution: TheaterExecution = {}): Promise<TheaterOperationResult> {
      if (!isSafeBookId(bookId)) return result(BAD_BOOK, 400);
      const session = await getChatSession(bookId, uid);
      if (!session) return result({ error: { code: "NOT_FOUND", message: "群不存在" } }, 404);
      const content = (body.content ?? "").trim();
      if (!content) return result({ error: { code: "EMPTY_CONTENT", message: "内容不能为空" } }, 400);
      const relay = body.relay === "agent-reply";
      const { generalMessageId: _untrustedMessageId, ...meta } = body.meta ?? {};
      const message = await appendChatMessage({ sessionId: session.id, senderKind: relay ? "system" : "user",
        senderName: relay ? "剧场" : body.senderName ?? "导演", ...(execution.ownerId ? { senderRef: execution.ownerId } : {}), content,
        ...(execution.sourceRef ? { sourceRef: execution.sourceRef } : {}),
        meta: { ...meta, ...(relay ? { relay: "agent-reply" } : {}), ...(execution.generalMessageId ? { generalMessageId: execution.generalMessageId } : {}) } });
      await execution.onMessage?.(message);
      return result({ message });
    },
    async reply(bookId: string, uid: string, body: TheaterReplyInput, execution: TheaterExecution = {}): Promise<TheaterOperationResult> {
      execution.signal?.throwIfAborted();
      if (!isSafeBookId(bookId)) return result(BAD_BOOK, 400);
      const session = await getChatSession(bookId, uid);
      if (!session) return result({ error: { code: "NOT_FOUND", message: "群不存在" } }, 404);
      if (session.kind === "round") {
        return result({ error: { code: "ROUND_SESSION", message: "仿真自动群的发言来自推演，不由这里生成" } }, 409);
      }
      const content = (body.content ?? "").trim();
      if (!content) {
        return result({ error: { code: "EMPTY_CONTENT", message: "内容不能为空" } }, 400);
      }
      const memberNames = Array.isArray(body.memberNames)
        ? body.memberNames.filter((n): n is string => typeof n === "string" && n.trim().length > 0)
        : [];
      if (memberNames.length === 0) {
        return result({ error: { code: "NO_MEMBERS", message: "群里没有角色" } }, 400);
      }

      const mentions = Array.isArray(body.mentions)
        ? body.mentions.filter((m): m is string => typeof m === "string")
        : [];
      const userMode = body.userMode === "guide" ? "guide" : "participate";
      // 导演这句先落库：哪怕生成失败，说过的话也还在群里。
      const directorLine = await appendChatMessage({
        sessionId: session.id,
        senderKind: "user",
        senderName: (body.senderName ?? "").trim() || "导演",
        senderRef: execution.ownerId,
        ...(execution.sourceRef ? { sourceRef: execution.sourceRef } : {}),
        content,
        meta: { userMode, ...(mentions.length ? { mentions } : {}), ...(execution.generalMessageId ? { generalMessageId: execution.generalMessageId } : {}) },
      });

      await execution.onMessage?.(directorLine);
      const cast = pickCast(await loadCast(root, bookId), memberNames);
      // 最近的对话（已含刚落库的导演这句）；chat.ts 再按上下文预算裁剪。
      const recent = await listChatMessages(session.id, { afterSeq: Math.max(0, directorLine.seq - HISTORY_LINES), limit: HISTORY_LINES });
      const history = recent.map((m) => ({
        senderName: m.senderName, senderRef: m.senderRef, kind: m.senderKind, content: m.content,
      }));

      const llm = { ...(execution.clients ?? await llmClients()), ...(execution.signal ? { signal: execution.signal } : {}) };
      const channel = speakingChannel(bookId, session, execution);
      let replies;
      try { replies = await generateGroupReplies(
        llm,
        {
          groupName: (body.groupName ?? "").trim() || "群聊",
          cast,
          history,
          content,
          userMode,
          mentions,
          ...(typeof body.max === "number" ? { max: body.max } : {}),
        },
        channel.handlers,
      ); } finally { channel.flushDeltas(); await channel.drain(); }
      await sinkIfChunkDone(bookId, session, replies.replies.length);
      /*
       * 一个人也没说成时，把原因带回去。
       *
       * 原来这里返回 `{replies: []}` 加 200——私聊时用户看到的就是「对面永远
       * 不吭声」，界面上没有任何可查的东西。而这类失败最常见的原因（模型名配错、
       * 密钥过期）恰恰都是用户自己能修的，藏起来只会让他以为功能坏了。
       */
      if (replies.replies.length === 0 && replies.silenced.length > 0) {
        return result({
          replies: [],
          error: { code: "NO_REPLY", message: `角色没能开口：${replies.silenced[0]!.reason}` },
          silenced: replies.silenced,
        }, 502);
      }
      return result({ replies: replies.replies, ...(replies.silenced.length > 0 ? { silenced: replies.silenced } : {}) });
    },
    async autoplay(bookId: string, uid: string, body: TheaterAutoplayInput, execution: TheaterExecution = {}): Promise<TheaterOperationResult> {
      execution.signal?.throwIfAborted();
      if (!isSafeBookId(bookId)) return result(BAD_BOOK, 400);
      const session = await getChatSession(bookId, uid);
      if (!session) return result({ error: { code: "NOT_FOUND", message: "群不存在" } }, 404);
      if (session.kind === "round") {
        return result({ error: { code: "ROUND_SESSION", message: "仿真自动群的发言来自推演" } }, 409);
      }

      const memberNames = Array.isArray(body.memberNames)
        ? body.memberNames.filter((n): n is string => typeof n === "string" && n.trim().length > 0)
        : [];
      if (memberNames.length < 2) {
        return result({ error: { code: "NEED_TWO", message: "至少两个角色才能对戏" } }, 400);
      }
      if (scenesRunning.has(session.id)) {
        return result({ error: { code: "SCENE_RUNNING", message: "这个群正在演，等这一段演完" } }, 409);
      }
      scenesRunning.add(session.id);
      try {
        const maxTurns = sceneTurns(body.turns);
        const goal = (body.goal ?? "").trim().slice(0, 300);
        const groupName = (body.groupName ?? "").trim() || session.title || "群聊";
        const cast = pickCast(await loadCast(root, bookId), memberNames);
        const llm = { ...(execution.clients ?? await llmClients()), ...(execution.signal ? { signal: execution.signal } : {}) };
        const recent = await listChatMessages(session.id, { afterSeq: 0, limit: 2000 });
        const history: HistoryLine[] = recent.slice(-HISTORY_LINES).map((m) => ({
          senderName: m.senderName, senderRef: m.senderRef, kind: m.senderKind, content: m.content,
        }));
        const lastReply = [...recent].reverse().find(m => m.senderKind === "agent");
        let lastSpeaker: string | null = lastReply ? pickCast(cast, [lastReply.senderRef])[0]?.uid || lastReply.senderRef : null;
        let spoken = 0;
        let stop = { reason: `演满 ${maxTurns} 拍，先停在这里`, by: "turns" };

        for (let turn = 1; turn <= maxTurns; turn += 1) {
          execution.signal?.throwIfAborted();
          const beat = await decideNextBeat(llm, { groupName, cast, history, turn, maxTurns, goal });
          if (!beat) { stop = { reason: "场记没排出下一拍，先停下交给你", by: "coordinator" }; break; }
          if (beat.status !== "continue") {
            stop = beat.status === "completed"
              ? { reason: beat.reason || "这一段演到位了", by: "completed" }
              : { reason: beat.reason || "接下来需要你拍板", by: "needs-input" };
            break;
          }
          const blocked = sceneGuard({ next: beat.next!, lastSpeaker });
          if (blocked) { stop = { reason: blocked, by: "guard" }; break; }

          const channel = speakingChannel(bookId, session, execution);
          let repeated = false;
          let generated;
          try { generated = await generateGroupReplies(
            llm,
            {
              groupName, cast, history,
              content: beat.cue ?? "",
              userMode: "participate",
              mentions: [beat.next!],
              max: 1,
              ...(beat.cue ? { cue: beat.cue } : {}),
            },
            {
              ...channel.handlers,
              onReply: async (reply) => {
                if (isRepeating(reply.content, history)) repeated = true;
                await channel.handlers.onReply?.(reply);
              },
            },
          ); } finally { channel.flushDeltas(); await channel.drain(); }
          const said = generated.replies[0];
          if (!said) {
            stop = { reason: `${beat.next} 没能开口：${generated.silenced[0]?.reason ?? "未知原因"}`, by: "silenced" };
            break;
          }
          spoken += 1;
          history.push({ senderName: said.name, senderRef: said.uid, kind: "agent", content: said.content });
          lastSpeaker = said.uid || said.name;
          if (repeated) { stop = { reason: "台词开始重复了，先停下交给你", by: "repeat" }; break; }
        }

        await postSceneNote(bookId, session, `这一段演了 ${spoken} 拍。${stop.reason}`, execution);
        await sinkIfChunkDone(bookId, session, spoken);
        return result({ turns: spoken, stoppedBy: stop.by, reason: stop.reason });
      } finally {
        scenesRunning.delete(session.id);
      }
    },
    async directorEvent(bookId: string, eventText: string) {
      if (!options.directorEvent) throw new Error("导演事件服务暂不可用");
      return options.directorEvent(bookId, eventText);
    },
  };
}
export type SimulationTheaterOperations = ReturnType<typeof createSimulationTheaterOperations>;
/** SSE 推给前端的一条已落库消息（id 与 messageOfDto 同口径：`m<id>`，SSE 和列表回流可按 id 去重）。 */
function liveMessage(m: ChatMessageRecord): Record<string, unknown> {
  return {
    id: `m${m.id}`,
    seq: m.seq,
    senderId: m.senderRef || (m.senderKind === "user" ? "user" : m.senderName),
    senderName: m.senderName,
    kind: m.senderKind,
    content: m.content,
    createdAt: Date.parse(m.createdAt) || Date.now(),
  };
}

/** 剧场群聊每攒够这么多句角色发言，沉淀一段。太碎会让每句闲聊都触发一次进化。 */
export const THEATER_SINK_CHUNK = 8;

/**
 * 这一轮回话有没有凑满新的一段；凑满了就把那一段拼成收口器认识的轨迹。
 *
 * 段号由角色发言的序号确定（第 k 段 = 第 k*8+1 到 (k+1)*8 句），runId 因此稳定：
 * 重启、重试都不会把同一段沉淀两次（收口器按 runId 幂等）。
 * 只沉淀**刚凑满**的那一段——更早的段落已经沉淀过，再喂一次会让导演手册重复吸收。
 */
export function theaterSinkChunk(
  messages: ReadonlyArray<Pick<ChatMessageRecord, "senderKind" | "senderRef" | "senderName" | "content">>,
  justAdded: number,
): { readonly index: number; readonly trajectory: Record<string, unknown> } | null {
  const lines = messages.filter((m) => m.senderKind === "agent" && m.content.trim());
  const done = Math.floor(lines.length / THEATER_SINK_CHUNK);
  const before = Math.floor((lines.length - justAdded) / THEATER_SINK_CHUNK);
  if (done === 0 || done === before) return null;
  const index = done - 1;
  const slice = lines.slice(index * THEATER_SINK_CHUNK, done * THEATER_SINK_CHUNK);
  const participants = [...new Map(slice.map(m => [m.senderRef || m.senderName, m])).values()];
  return {
    index,
    trajectory: {
      agent_configs: participants.map(m => ({ name: m.senderName, ...(m.senderRef && m.senderRef !== m.senderName ? { agent_uid: m.senderRef } : {}) })),
      actions: slice.map((m) => ({ agent_name: m.senderName, ...(m.senderRef && m.senderRef !== m.senderName ? { agent_uid: m.senderRef } : {}), action_type: "create_post", action_args: { content: m.content } })),
    },
  };
}
