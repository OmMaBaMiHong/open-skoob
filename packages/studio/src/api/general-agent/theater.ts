import { createHash } from "node:crypto";
import { generalTextResult, type AgentMessageInput, type GeneralTurnContext, type PublicEventData } from "@skoob/core";
import { getChatSession, listChatMessages, GeneralAgentError, type ChatMessageRecord, type ChatSessionRecord, type GeneralAgentStore, type GeneralRunLease } from "@skoob/core/db";
import { isSafeBookId } from "../safety.js";
import { loadCast, pickCast } from "../simulation-theater/cast.js";
import type { SimulationTheaterOperations, TheaterClients } from "../simulation-theater/operations.js";

const sourceKey = (bookId: string, uid: string) => `theater:${bookId}:${uid}`;
// Keep long user-owned book titles inside the existing General clientRequestId contract.
const sessionKey = (bookId: string, uid: string) => `theater:${createHash("sha256").update(JSON.stringify([bookId, uid])).digest("hex")}`;
type TheaterInput = NonNullable<AgentMessageInput["theater"]>;
export function theaterMessageEvent(message: ChatMessageRecord): Extract<PublicEventData, { type: "message" }> {
  return { type: "message", payload: {
    messageId: typeof message.meta.generalMessageId === "string" ? message.meta.generalMessageId : `theater:${message.id}`,
    role: message.senderKind === "user" ? "user" : "assistant", parts: [{ type: "text", text: message.content }], final: true,
    sender: { id: message.senderRef || (message.senderKind === "user" ? "user" : message.senderName), name: message.senderName },
    presentation: { kind: message.senderKind, ...(message.action ? { action: message.action } : {}), ...(message.round !== null ? { round: message.round } : {}), timestamp: Date.parse(message.createdAt) || 0 },
  } };
}

/** The domain chat remains authoritative. General only imports new public message events. */
export class GeneralTheaterService {
  constructor(readonly store: GeneralAgentStore, readonly operations: SimulationTheaterOperations,
    readonly authorize: (ownerId: string, bookId: string, write: boolean) => Promise<void>,
    readonly resolveClients: (input: AgentMessageInput) => Promise<TheaterClients>, readonly root = "") {}

  private async session(ownerId: string, bookId: string, uid: string, write: boolean) {
    if (!isSafeBookId(bookId)) throw new GeneralAgentError("INVALID_BOOK_ID", "bookId 非法", 400);
    await this.authorize(ownerId, bookId, write);
    const session = await getChatSession(bookId, uid);
    if (!session) throw new GeneralAgentError("NOT_FOUND", "群不存在", 404);
    return session;
  }
  async importMessages(ownerId: string, generalSessionId: string, session: ChatSessionRecord) {
    const key = sourceKey(session.bookId, session.uid);
    let after = await this.store.conversationImportCursor(ownerId, generalSessionId, key);
    for (;;) {
      const messages = await listChatMessages(session.id, { afterSeq: after, limit: 200 });
      if (!messages.length) return;
      after = await this.store.importConversationMessages(ownerId, generalSessionId, { sourceKey: key, after: messages.at(-1)!.seq,
        events: messages.map(message => theaterMessageEvent(message)) });
      if (messages.length < 200) return;
    }
  }
  async conversation(ownerId: string, bookId: string, uid: string) {
    const session = await this.session(ownerId, bookId, uid, false);
    const result = await this.store.createSession(ownerId, sessionKey(bookId, uid));
    await this.importMessages(ownerId, result.sessionId, session);
    return result;
  }
  private async bound(lease: Pick<GeneralRunLease, "ownerId" | "sessionId">, theater: TheaterInput) {
    const session = await this.session(lease.ownerId, theater.bookId, theater.sessionUid, true);
    const canonical = await this.store.createSession(lease.ownerId, sessionKey(theater.bookId, theater.sessionUid));
    if (canonical.sessionId !== lease.sessionId) throw new GeneralAgentError("SESSION_MISMATCH", "剧场会话参数不一致", 400);
    return session;
  }
  async authorizeInput(ownerId: string, input: AgentMessageInput) {
    if (!input.theater) return false;
    await this.bound({ ownerId, sessionId: input.sessionId }, input.theater);
    return true;
  }
  async prepare(lease: GeneralRunLease, input: AgentMessageInput): Promise<GeneralTurnContext | null> {
    if (!input.theater || input.theater.action === "discuss") return null;
    const theater = input.theater;
    await this.bound(lease, theater);
    const text = input.parts.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
    return { systemPrompt: "", directTool: { name: "theater_action", args: {} }, capabilities: [{ available: true, effect: "private_write", replaySafe: false,
      tool: { name: "theater_action", label: theater.action === "autoplay" ? "剧场对戏" : theater.action === "director_event" ? "导演事件" : "角色接话",
        description: "执行当前群的原剧场操作", parameters: { type: "object", properties: {}, additionalProperties: false },
        execute: async (_callId, _args, signal) => {
          signal?.throwIfAborted();
          const session = await this.bound(lease, theater);
          await this.importMessages(lease.ownerId, lease.sessionId, session);
          if (theater.action === "director_event") {
            if (!text.trim()) throw new GeneralAgentError("INVALID_INPUT", "event_text is required", 400);
            const delivery = await this.operations.directorEvent(theater.bookId, text.trim());
            const note = delivery === "live" ? "已投进正在推演的这一场，下一轮发生" : "眼下没有在推演，已排进下一场开场";
            const onMessage = async () => this.importMessages(lease.ownerId, lease.sessionId, session);
            await this.operations.chat(theater.bookId, theater.sessionUid, { content: `【剧情事件】${text.trim()}`, meta: { directorEvent: true, delivery, userMode: theater.userMode ?? "participate" } },
              { ownerId: lease.ownerId, generalMessageId: input.messageId, sourceRef: `general:${lease.id}:director-event`, onMessage });
            await this.operations.chat(theater.bookId, theater.sessionUid, { content: note, relay: "agent-reply" },
              { ownerId: lease.ownerId, sourceRef: `general:${lease.id}:director-event-receipt`, onMessage });
            return generalTextResult({ status: "succeeded", delivery, message: note });
          }
          const execution = { ownerId: lease.ownerId, signal, clients: await this.resolveClients(input), generalMessageId: input.messageId,
            onMessage: async () => this.importMessages(lease.ownerId, lease.sessionId, session),
            onMessageProgress: async (message: import("../simulation-theater/operations.js").TheaterMessageProgress) => {
              const event: Extract<PublicEventData, { type: "message" }> = { type: "message", payload: { messageId: message.messageId,
                role: "assistant", parts: message.aborted ? [] : [{ type: "text", text: message.content }], final: message.final,
                sender: { id: message.senderId, name: message.senderName }, presentation: { kind: "agent", ...(message.timestamp !== undefined ? { timestamp: message.timestamp } : {}) } } };
              // Final/abort only publishes an already settled domain line or clears a transient bubble.
              if (message.final) await this.store.appendEvent(lease.ownerId, lease.sessionId, lease.id, event);
              else await this.store.appendRunEvent(lease, event);
            } };
          try {
            const result = theater.action === "autoplay"
              ? await this.operations.autoplay(theater.bookId, theater.sessionUid, { ...theater, goal: text }, execution)
              : await this.operations.reply(theater.bookId, theater.sessionUid, { ...theater, content: text }, execution);
            if (result.status !== 200) {
              const error = result.body.error as { code: string; message: string };
              throw new GeneralAgentError(error.code, error.message, result.status);
            }
            return generalTextResult({ status: "succeeded", ...result.body });
          } finally { await this.importMessages(lease.ownerId, lease.sessionId, session); }
        },
      },
    }] };
  }
  async discussInstruction(input: AgentMessageInput) {
    if (input.theater?.action !== "discuss") return undefined;
    const theater = input.theater;
    const cast = pickCast(await loadCast(this.root, theater.bookId), theater.memberNames ?? []);
    const text = input.parts.flatMap(part => part.type === "text" ? [part.text] : []).join("\n").trim();
    return [`【仿真剧场 · ${theater.groupName ?? "群聊"}】`, `在场角色：${cast.map(member => member.name).join("、") || "（暂无）"}`,
      theater.mentions?.length ? `点名回应：${theater.mentions.join("、")}` : "", `${theater.userMode === "guide" ? "导演（指令）" : "导演（建议）"}：${text}`].filter(Boolean).join("\n");
  }
  async beforePrepare(lease: GeneralRunLease, input: AgentMessageInput) {
    if (input.theater?.action !== "discuss") return;
    const session = await this.bound(lease, input.theater);
    const content = input.parts.flatMap(part => part.type === "text" ? [part.text] : []).join("\n").trim();
    if (!content) return;
    await this.operations.chat(input.theater.bookId, input.theater.sessionUid, { content,
      meta: { userMode: input.theater.userMode ?? "participate", mentions: input.theater.mentions ?? [] } },
      { ownerId: lease.ownerId, generalMessageId: input.messageId, sourceRef: `general:${lease.sessionId}:${input.messageId}:director` });
    await this.importMessages(lease.ownerId, lease.sessionId, session);
  }
  async afterCompleted(lease: GeneralRunLease, context: { inputs: AgentMessageInput[]; response?: { text: string; messageId: string } }) {
    const input = [...context.inputs].reverse().find(input => input.theater?.action === "discuss");
    if (input && context.response) await this.completed(lease, input, context.response);
  }
  async completed(lease: GeneralRunLease, input: AgentMessageInput, response: { text: string; messageId: string }) {
    if (input.theater?.action !== "discuss" || !response.text.trim()) return;
    const session = await this.bound(lease, input.theater);
    await this.operations.chat(input.theater.bookId, input.theater.sessionUid, { content: response.text, relay: "agent-reply" },
      { ownerId: lease.ownerId, generalMessageId: response.messageId, sourceRef: `general:${lease.id}:agent-reply` });
    await this.importMessages(lease.ownerId, lease.sessionId, session);
  }
}
