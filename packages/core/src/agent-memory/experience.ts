/** The original task supplies identity/scope; this module only retains and recalls its existing reports. */
import { createHash } from "node:crypto";
import type { Pool as MemoryDatabase } from "pg";
import { AgentMemoryStore } from "@skoob/memory/storage/agent-memory-store";
import type { MemoryScope } from "@skoob/memory/contracts";
import { createMemorySearch } from "@skoob/memory/native";

/** Resolved by the original WorkTeam owner/subject/resource checks, never copied from model-supplied scope. */
export interface AgentExperienceContext {
  readonly ownerId: string;
  readonly taskId: string;
  readonly agentUid: string;
  readonly namespace?: "agent" | "user_assistant";
  readonly bookId?: string;
  readonly branchKey?: string;
  /** Trusted original Host resolution; never copied from a network or model payload. */
  readonly memoryScope?: MemoryScope;
}

export interface AgentExperienceSubject { readonly namespace: "agent" | "user_assistant"; readonly uid: string }
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const subjectOf = (context: AgentExperienceContext): AgentExperienceSubject => ({ namespace: context.namespace ?? "agent", uid: context.agentUid });
const sourcePrefix = (context: AgentExperienceContext) => `${context.namespace === "user_assistant" ? "avatar-task" : "agent-task"}:${encodeURIComponent(context.agentUid)}:`;
const keyPrefix = (context: AgentExperienceContext) => `${context.namespace === "user_assistant" ? "avatar" : "agent"}:${encodeURIComponent(context.agentUid)}:experience:`;

async function memoryScope(pool: MemoryDatabase, context: AgentExperienceContext): Promise<MemoryScope> {
  if (context.memoryScope) return { ...context.memoryScope };
  if (!context.bookId) return { ownerId: context.ownerId, domain: "user", domainId: context.ownerId, branchKey: context.branchKey ?? "main" };
  // A co-creator's login is not the book memory's owner. The caller has already checked the original book access.
  const book = (await pool.query<{ owner_user_id: string | null }>("SELECT owner_user_id FROM book WHERE slug=$1", [context.bookId])).rows[0];
  if (!book?.owner_user_id) throw new Error("MEMORY_SCOPE_NOT_FOUND");
  return { ownerId: book.owner_user_id, domain: "book", domainId: context.bookId, branchKey: context.branchKey ?? "main" };
}

/** Read only this original Agent's task sources; these sources are not UserMemory preference grants. */
export async function readAgentExperience(pool: MemoryDatabase, context: AgentExperienceContext, query = "", maxChars = 2000) {
  const scope = await memoryScope(pool, context), store = new AgentMemoryStore(pool);
  // Existing simulation/character memories retain their original keys and evidence checks.
  const legacy = scope.domain === "book" ? await store.snapshot(scope,
    ["经历", "关系", "底账", "手段", "画像"].map(key => `agent:${context.agentUid}:${key}`)) : undefined;
  const sources = (await store.listSources(scope, undefined, sourcePrefix(context))).filter(source => !source.deleted && source.contentHash);
  const snapshot = await store.freezeRead(scope, sources.map(source => ({ type: "source" as const,
    sourceRef: source.sourceRef, revisionId: source.revisionId, contentHash: source.contentHash! })),
  sources.map(source => `${keyPrefix(context)}${hash(source.sourceRef)}`));
  const search = await createMemorySearch(store, snapshot, null);
  const result = await search(query, 0);
  // Search briefs are discovery labels, not the experience itself. Long original IDs can fill an entire brief.
  const experiences = await Promise.all(result.items.filter(item => item.logicalKey.startsWith(keyPrefix(context)))
    .map(async item => {
      const detail = await store.readDetail(snapshot, item.revisionId, { limit: maxChars });
      return `[${item.kind}] ${detail.content}`;
    }));
  const recall = [
    ...(legacy?.memories ?? []).filter(item => !query || item.content.toLowerCase().includes(query.toLowerCase()))
      .map(item => `[${item.kind}] ${item.content}`),
    ...experiences,
  ].join("\n").slice(0, maxChars);
  return { subject: subjectOf(context), scope, recall, snapshotDigest: snapshot.digest,
    revisionIds: [...(legacy?.memories.map(item => item.revisionId) ?? []),
      ...result.items.filter(item => item.logicalKey.startsWith(keyPrefix(context))).map(item => item.revisionId)] };
}

/** Save an existing report through the original evidence/proposal/acceptance API, without another model call. */
export async function retainAgentExperience(pool: MemoryDatabase, context: AgentExperienceContext,
  input: { ticketId: string; title: string; report: string; usage?: unknown; workingNote?: boolean }) {
  const scope = await memoryScope(pool, context), store = new AgentMemoryStore(pool);
  const rawUsage = input.usage && typeof input.usage === "object" ? input.usage as Record<string, unknown> : undefined;
  const usageLine = rawUsage && typeof rawUsage.model === "string" && typeof rawUsage.totalTokens === "number"
    ? `\n任务用量：${String(rawUsage.provider ?? "")}/${rawUsage.model} 共 ${Number(rawUsage.requests ?? 0)} 次请求，`
      + `输入 ${Number(rawUsage.inputTokens ?? 0)} / 输出 ${Number(rawUsage.outputTokens ?? 0)} / 缓存读 ${Number(rawUsage.cacheReadTokens ?? 0)} tokens（合计 ${rawUsage.totalTokens}）。` : "";
  const content = `原Agent ${context.agentUid} ${input.workingNote ? "记录当前任务的工作笔记" : "完成任务"} ${context.taskId}（${input.workingNote ? "工作笔记" : "工作回执"} ${input.ticketId}）：${input.title}。`
    + `以下为该主体的任务报告／经历，不是用户偏好、已确认剧情事实或已验证的专业方法。\n${input.report}${usageLine}`;
  const contentHash = hash(content);
  const sourceRef = `${sourcePrefix(context)}${encodeURIComponent(context.taskId)}:${encodeURIComponent(input.ticketId)}:${contentHash}`;
  const source = await store.recordSource(scope, { sourceRef, commandKey: hash(sourceRef), contentHash, contentRef: sourceRef });
  const proposal = { commandKey: hash(`${sourceRef}:experience`), logicalKey: `${keyPrefix(context)}${hash(sourceRef)}`,
    kind: "summary" as const, content, expectedRevision: null,
    evidence: [{ type: "source" as const, sourceRef, revisionId: source.revisionId, contentHash: source.contentHash! }],
    audit: { actorId: context.ownerId, taskId: context.taskId, reason: input.workingNote ? "原Agent当前工作的有来源笔记候选" : "原Agent已完成任务的有来源报告", policyVersion: "agent-task-experience-v1" } };
  const prior = await store.readCommandReceipt(scope, "propose", proposal);
  const candidate = prior ?? await store.propose(scope, proposal);
  const decision = await store.accept(scope, { commandKey: `${proposal.commandKey}:accept`, revisionId: candidate.revisionId, audit: proposal.audit });
  return { subject: subjectOf(context), status: decision.status, accepted: decision.status === "accepted" };
}
