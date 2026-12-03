/** The original task supplies identity/scope; this module only retains and recalls its existing reports. */
import { createHash } from "node:crypto";
import type { Pool as MemoryDatabase } from "pg";
import { AgentMemoryStore } from "@skoob/memory/storage/agent-memory-store";
import type { MemoryScope } from "@skoob/memory/contracts";
import { createMemorySearch } from "@skoob/memory/native";
import { extractQueryTerms } from "@skoob/memory";
import { getMemoryRuntimePorts } from "../utils/memory-retrieval.js";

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

const publicTheaterTask = "theater-public:";
export const publicTheaterTaskId = (runId: string) => publicTheaterTask + runId;
export const participantTheaterScope = (ownerId: string, bookId: string): MemoryScope =>
  ({ ownerId, domain: "user", domainId: ownerId, branchKey: `theater:${bookId}` });

export async function freezeAgentExperiences(store: AgentMemoryStore, scope: MemoryScope, subject: AgentExperienceSubject) {
  const context = { ownerId: scope.ownerId, taskId: "", agentUid: subject.uid, namespace: subject.namespace };
  const sharedTheater = scope.domain === "book" && scope.branchKey === "theater";
  // Older theater reports combined public dialogue and private messages in the same source.
  const prefix = sourcePrefix(context) + (sharedTheater ? encodeURIComponent(publicTheaterTask) : "");
  const sources = (await store.listSources(scope, undefined, prefix)).filter(source => !source.deleted && source.contentHash);
  return store.freezeRead(scope, sources.map(source => ({ type: "source" as const,
    sourceRef: source.sourceRef, revisionId: source.revisionId, contentHash: source.contentHash! })),
    sources.map(source => keyPrefix(context) + hash(source.sourceRef)));
}

async function memoryScope(pool: MemoryDatabase, context: AgentExperienceContext): Promise<MemoryScope> {
  if (context.memoryScope) return { ...context.memoryScope };
  if (context.namespace === "user_assistant" && context.bookId && context.branchKey === "theater") {
    return participantTheaterScope(context.ownerId, context.bookId);
  }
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
  const legacy = scope.domain === "book" && scope.branchKey !== "theater" ? await store.snapshot(scope,
    ["经历", "关系", "底账", "手段", "画像"].map(key => `agent:${context.agentUid}:${key}`)) : undefined;
  const snapshot = await freezeAgentExperiences(store, scope, subjectOf(context));
  const { memoryIndex } = getMemoryRuntimePorts();
  const search = await createMemorySearch(store, snapshot, memoryIndex);
  const trimmed = query.trim();
  const normalizedQuery = trimmed.length > 200
    ? (extractQueryTerms(trimmed, undefined, []).slice(0, 8).join(" ").slice(0, 180) || trimmed.slice(0, 180))
    : trimmed;
  let result = await search(normalizedQuery, 0);
  let matched = result.items.filter(item => item.logicalKey.startsWith(keyPrefix(context)));
  if (!matched.length && normalizedQuery) {
    const terms = extractQueryTerms(trimmed, undefined, []).filter(term => term.length >= 2 && term !== normalizedQuery).slice(0, 3);
    for (const term of terms) {
      const hit = await search(term.slice(0, 180), 0);
      const found = hit.items.filter(item => item.logicalKey.startsWith(keyPrefix(context)));
      if (found.length) { matched = found; break; }
    }
  }
  if (!matched.length && normalizedQuery) {
    // Fallback to most recent experiences when prompt wording doesn't lexically match older task reports.
    const recent = await search("", 0);
    matched = recent.items.filter(item => item.logicalKey.startsWith(keyPrefix(context))).slice(0, 3);
  }
  // Single batched transaction read instead of N parallel readDetail transactions.
  const details = matched.length
    ? await store.readDetails(snapshot, matched.map(item => item.revisionId), { limit: maxChars })
    : [];
  const detailByRev = new Map(details.map(detail => [detail.revisionId, detail]));
  const experiences = matched
    .map(item => {
      const detail = detailByRev.get(item.revisionId);
      return detail ? `[${item.kind}] ${detail.content}` : `[${item.kind}] ${item.brief}`;
    });
  const legacyMemories = legacy?.memories ?? [];
  const legacyTerms = normalizedQuery ? extractQueryTerms(trimmed, undefined, []).map(term => term.toLowerCase()) : [];
  const matchedLegacy = !normalizedQuery
    ? legacyMemories
    : (() => {
        const hits = legacyMemories.filter(item => {
          const lower = item.content.toLowerCase();
          return lower.includes(normalizedQuery.toLowerCase()) || legacyTerms.some(term => term.length >= 2 && lower.includes(term));
        });
        return hits.length > 0 ? hits : legacyMemories.slice(0, 3);
      })();
  const recall = [
    ...matchedLegacy.map(item => `[${item.kind}] ${item.content}`),
    ...experiences,
  ].join("\n").slice(0, maxChars);
  return { subject: subjectOf(context), scope, recall, snapshotDigest: snapshot.digest,
    revisionIds: [...matchedLegacy.map(item => item.revisionId),
      ...matched.map(item => item.revisionId)] };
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
