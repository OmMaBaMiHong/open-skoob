import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { AgentMemoryStore, extractQueryTerms, type MemoryScope, type MemoryReadSnapshot, type SourceEvidence } from "@skoob/memory";
import { createMemorySearch } from "@skoob/memory/native";
import { getMemoryRuntimePorts } from "../utils/memory-retrieval.js";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");

/** 用户范围复用统一记忆库；原输入和书内证据仍由各自的存储拥有。 */
export class UserMemory {
  readonly store: AgentMemoryStore;
  readonly scope: MemoryScope;
  constructor(readonly pool: Pool, readonly ownerId: string) {
    this.store = new AgentMemoryStore(pool);
    this.scope = { ownerId, domain: "user", domainId: ownerId, branchKey: "main" };
  }

  async inputSource(sessionId: string, messageId: string) {
    const row = (await this.pool.query("SELECT request_hash,payload FROM agent_input WHERE owner_id=$1 AND session_id=$2 AND message_id=$3", [this.ownerId, sessionId, messageId])).rows[0];
    if (!row) throw new Error("USER_MEMORY_INPUT_NOT_FOUND");
    const text = row.payload.parts.filter((part: { type: string }) => part.type === "text").map((part: { text: string }) => part.text).join("\n\n").trim();
    if (!text) return null;
    const sourceRef = `general-input:${encodeURIComponent(sessionId)}:${encodeURIComponent(messageId)}`;
    const source = await this.store.recordSource(this.scope, { sourceRef, commandKey: hash(`${sourceRef}:${row.request_hash}`),
      contentHash: row.request_hash, contentRef: sourceRef });
    return { source, text };
  }

  async freeze(): Promise<MemoryReadSnapshot> {
    const sources = await this.store.listSources(this.scope);
    const inputs = sources.filter(source => source.sourceRef.startsWith("general-input:")).map(source => source.sourceRef.split(":"));
    const rows = inputs.length ? (await this.pool.query("SELECT session_id,message_id,request_hash FROM agent_input WHERE owner_id=$1 AND session_id=ANY($2::text[]) AND message_id=ANY($3::text[])",
      [this.ownerId, inputs.map(parts => decodeURIComponent(parts[1]!)), inputs.map(parts => decodeURIComponent(parts[2]!))])).rows : [];
    const live = new Map(rows.map(row => [`general-input:${encodeURIComponent(row.session_id)}:${encodeURIComponent(row.message_id)}`, row.request_hash]));
    const runIds = sources.filter(source => source.sourceRef.startsWith("general-run:")).map(source => decodeURIComponent(source.sourceRef.slice("general-run:".length)));
    const runs = runIds.length ? (await this.pool.query("SELECT slug,revision,status FROM agent_run WHERE owner_id=$1 AND slug=ANY($2::text[])", [this.ownerId, runIds])).rows : [];
    const liveRuns = new Map(runs.map(row => [row.slug, row]));
    const avatarRefs = new Map(sources.filter(source => !source.deleted && source.sourceRef.startsWith("avatar-run:")).map(source =>
      [source.sourceRef, JSON.parse(source.contentRef!) as { ownerId: string; bookId: string; sourceRef: string; revisionId: string; contentHash: string }]));
    const books = avatarRefs.size ? (await this.pool.query("SELECT slug,owner_user_id FROM book WHERE slug=ANY($1::text[])",
      [[...new Set([...avatarRefs.values()].map(ref => ref.bookId))]])).rows : [];
    const liveBooks = new Map(books.map(row => [row.slug, row.owner_user_id]));
    const grant: SourceEvidence[] = [];
    let invalidated = false;
    for (const source of sources) {
      if (source.deleted || !source.contentHash) continue;
      if (source.sourceRef.startsWith("general-input:")) {
        if (live.get(source.sourceRef) !== source.contentHash) {
          await this.store.recordSource(this.scope, { sourceRef: source.sourceRef, commandKey: hash(`deleted:${source.revisionId}`), contentHash: null, contentRef: null });
          invalidated = true;
          continue;
        }
      } else if (source.sourceRef.startsWith("general-run:")) {
        const ref = JSON.parse(source.contentRef!) as { runId: string; revision: string };
        const run = liveRuns.get(ref.runId);
        if (!run || run.status !== "succeeded" || String(run.revision) !== ref.revision) {
          await this.store.recordSource(this.scope, { sourceRef: source.sourceRef, commandKey: hash(`deleted:${source.revisionId}`), contentHash: null, contentRef: null });
          invalidated = true;
          continue;
        }
      } else if (source.sourceRef.startsWith("avatar-run:")) {
        const ref = avatarRefs.get(source.sourceRef)!;
        const current = liveBooks.get(ref.bookId) === ref.ownerId
          ? await this.store.readSource({ ownerId: ref.ownerId, domain: "book", domainId: ref.bookId, branchKey: "main" }, ref.sourceRef) : null;
        if (!current || current.deleted || current.revisionId !== ref.revisionId || current.contentHash !== ref.contentHash) {
          await this.store.recordSource(this.scope, { sourceRef: source.sourceRef, commandKey: hash(`deleted:${source.revisionId}`), contentHash: null, contentRef: null });
          invalidated = true;
          continue;
        }
      } else continue;
      grant.push({ type: "source", sourceRef: source.sourceRef, revisionId: source.revisionId, contentHash: source.contentHash });
    }
    const snapshot = await this.store.freezeRead(this.scope, grant);
    if (invalidated) await this.refreshProjection(snapshot);
    return snapshot;
  }

  async recordTask(runId: string) {
    const run = (await this.pool.query("SELECT revision,checkpoint FROM agent_run WHERE owner_id=$1 AND slug=$2 AND status='succeeded'", [this.ownerId, runId])).rows[0];
    if (!run) return;
    const messages: Array<{ role: string; toolName?: string; isError?: boolean; content?: unknown }> = run.checkpoint.messages ?? [];
    let lastUser = messages.length - 1;
    while (lastUser >= 0 && messages[lastUser]?.role !== "user") lastUser--;
    const current = messages.slice(lastUser + 1);
    const methods = [...new Set(current.filter(message => message.role === "toolResult" && !message.isError && message.toolName
      && !["search_user_memory", "read_user_memory", "retain_user_memory", "request_user_input"].includes(message.toolName)).map(message => message.toolName))];
    const answer = [...current].reverse().find(message => message.role === "assistant");
    const text = Array.isArray(answer?.content) ? answer.content.filter(part => part.type === "text").map(part => part.text).join("\n").trim() : "";
    if (!methods.length || !text) return;
    const sourceRef = `general-run:${encodeURIComponent(runId)}`;
    const source = await this.store.recordSource(this.scope, { sourceRef, commandKey: hash(`${sourceRef}:${run.revision}`), contentHash: hash(JSON.stringify(current)),
      contentRef: JSON.stringify({ runId, revision: String(run.revision) }) });
    await this.retain({ commandKey: hash(`${sourceRef}:experience`), key: "experience:task", kind: "summary",
      content: `已完成任务 ${runId}。实际调用：${methods.join("、")}。以下是任务输出，不能当作用户本人偏好或已确认剧情事实。\n${text.slice(0, 8000)}`,
      evidence: { type: "source", sourceRef, revisionId: source.revisionId, contentHash: source.contentHash! } });
  }

  async retain(input: { commandKey: string; key: string; kind: "preference" | "note" | "summary"; content: string; evidence: SourceEvidence }) {
    const logicalKey = `user:${input.key}:${hash(input.evidence.sourceRef).slice(0, 24)}`;
    const proposal = { commandKey: input.commandKey, logicalKey, kind: input.kind, content: input.content,
      expectedRevision: null,
      evidence: [input.evidence], audit: { actorId: this.ownerId, reason: "本人表达、任务反馈或已授权化身经历", policyVersion: "user-memory-v1" } };
    const prior = await this.store.readCommandReceipt(this.scope, "propose", proposal);
    // 重放用原候选恢复回执，不能因当前 head 变化重新提出同一次操作。
    const candidate = prior ?? await this.store.propose(this.scope, proposal);
    const decision = await this.store.accept(this.scope, { commandKey: `${input.commandKey}:accept`, revisionId: candidate.revisionId, audit: proposal.audit });
    if (decision.status === "accepted") await this.refreshProjection();
    return { ...decision, accepted: decision.status === "accepted" };
  }

  async refreshProjection(snapshot?: MemoryReadSnapshot) {
    snapshot ??= await this.freeze();
    const projection = { memories: snapshot.entries.length, experiences: snapshot.entries.filter(entry => entry.logicalKey.startsWith("user:experience:")).length };
    await this.pool.query("UPDATE user_assistant SET profile_extra=jsonb_set(profile_extra,'{userMemory}',$2::jsonb),updated_at=now() WHERE owner_user_id=$1", [this.ownerId, JSON.stringify(projection)]);
    return projection;
  }

  async recall(query: string, maxChars = 900, options?: { allowedKeyPrefixes?: readonly string[] }): Promise<string> {
    const snapshot = await this.freeze();
    if (!snapshot.entries.length) return "";
    const { memoryIndex } = getMemoryRuntimePorts();
    const search = await createMemorySearch(this.store, snapshot, memoryIndex);
    const trimmed = query.trim();
    const normalized = trimmed.length > 200
      ? (extractQueryTerms(trimmed, undefined, []).slice(0, 8).join(" ").slice(0, 180) || trimmed.slice(0, 180))
      : trimmed;
    const result = await search(normalized, 0);
    const items = options?.allowedKeyPrefixes?.length
      ? result.items.filter(item => options.allowedKeyPrefixes!.some(prefix => item.logicalKey.startsWith(prefix)))
      : result.items;
    return items.map(item => `[${item.kind}] ${item.brief}`).join("\n").slice(0, maxChars);
  }
}
