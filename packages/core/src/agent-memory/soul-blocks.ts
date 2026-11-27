import { createHash, randomUUID } from "node:crypto";
import {
  SOUL_BLOCK_DEFINITIONS, SoulBlockRollbackSchema, SoulBlockWriteSchema, SoulMemoryContextRefSchema,
  type SoulBlock, type SoulBlockEvidence, type SoulBlockHistory, type SoulBlockId, type SoulBlockOrigin,
  type SoulBlockRollback, type SoulBlockSourceView, type SoulBlocksView, type SoulBlockScope, type SoulBlockWrite, type SoulBlockWriteActor,
  type SoulMemoryContextRef, type SoulSubjectRef,
} from "@skoob/engine-contracts";
import { AgentMemoryStore } from "@skoob/memory/storage/agent-memory-store";
import { z } from "zod";
import { GeneralAgentError } from "../db/general-agent-events.js";
import type { SoulHost, SoulIdentity } from "./soul.js";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const logicalKey = (subject: SoulSubjectRef) => `soul:${subject.namespace}:${encodeURIComponent(subject.uid)}:block:working-notes`;
const sameScope = (left: SoulBlockScope, right: SoulBlockScope) => left.ownerId === right.ownerId && left.domain === right.domain
  && left.domainId === right.domainId && left.branchKey === right.branchKey;
const Payload = z.object({
  schemaVersion: z.literal(1), blockId: z.literal("working-notes"), content: z.string(),
  origin: z.object({ kind: z.enum(["user-edit", "agent-edit", "rollback"]), actorId: z.string().min(1), reason: z.string(),
    taskId: z.string().optional(), basedOnRevision: z.string().uuid().nullable(), restoredFromRevision: z.string().uuid().optional() }).strict(),
  source: z.object({ type: z.literal("source"), sourceRef: z.string().min(1), revisionId: z.string().uuid(), contentHash: z.string().min(1) }).strict(),
}).strict();
type BlockPayload = z.infer<typeof Payload>;

/** Only the original Host can turn a resource reference into a memory scope. */
export async function resolveSoulBlockScope(host: SoulHost, ownerId: string, subject: SoulSubjectRef,
  contextRef?: SoulMemoryContextRef, access: "read" | "write" | "identity" = "read"): Promise<SoulBlockScope> {
  const context = contextRef === undefined ? undefined : SoulMemoryContextRefSchema.parse(contextRef);
  if (context && !host.memoryScope) {
    throw new GeneralAgentError("SOUL_CONTEXT_SCOPE_UNAVAILABLE", "当前宿主尚不能解析所选工作范围，请回读原作品或任务后继续。", 409);
  }
  return host.memoryScope ? host.memoryScope(ownerId, subject, context, access)
    : { ownerId, domain: "user", domainId: ownerId, branchKey: "main" };
}

export function soulWorkingNotesDefinition(scope: SoulBlockScope) {
  const definition = SOUL_BLOCK_DEFINITIONS[1];
  if (scope.domain === "book") return { ...definition, label: "本书／支线工作备注与方法补充",
    description: "当前作品或原支线范围内为原主体保存的工作备注和方法候选，由原书所有者范围共享；允许清空，不代替原身份、用户偏好或原书正史。" };
  if (scope.domain === "task") return { ...definition, label: "当前任务工作备注与方法补充",
    description: "当前任务范围内为原主体保存的工作备注和方法候选；允许清空，不代替原身份、用户偏好或已确认剧情。" };
  return definition;
}

export function soulWorkingNotesPurpose(scope: SoulBlockScope) {
  return scope.domain === "book" ? "本书／支线工作备注与方法候选，由原书所有者范围共享，不覆盖原身份、手写锚点、用户偏好或原书正史"
    : scope.domain === "task" ? "当前任务工作备注与方法候选，不覆盖原身份、手写锚点、用户偏好或已确认剧情"
      : "私人工作备注与方法候选，不覆盖原身份、手写锚点、用户偏好或已确认剧情";
}

/** A JSON data envelope keeps user text, including XML-like closing tags, inside its value. */
export function serializeSoulData(value: unknown): string {
  const ordered = (item: unknown): unknown => Array.isArray(item) ? item.map(ordered)
    : item && typeof item === "object" ? Object.fromEntries(Object.entries(item).sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, ordered(entry)])) : item;
  return (JSON.stringify(ordered(value)) ?? "null").replace(/[<>&\u2028\u2029]/g, character => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

export class SoulBlockConflictError extends GeneralAgentError {
  constructor(readonly subject: SoulSubjectRef, readonly blockId: SoulBlockId,
    readonly draft: SoulBlockWrite, readonly latest: SoulBlock, readonly proposedRevision: string) {
    super("SOUL_BLOCK_REVISION_CONFLICT", `工作备注已有新修订 ${latest.revisionId ?? "（来源当前不可读取）"}；草稿与提交依据已保留，请回读后继续。`, 409);
  }
}

/** A view over the original identity and original AgentMemoryStore; it owns no roster or second memory head. */
export class SoulBlocks {
  constructor(readonly memory: AgentMemoryStore, readonly host: SoulHost) {}

  private async resolve(ownerId: string, subject: SoulSubjectRef, resolvedIdentity?: SoulIdentity,
    contextRef?: SoulMemoryContextRef, access: "read" | "write" = "read", expectedScope?: SoulBlockScope) {
    const identity = resolvedIdentity ?? await this.host.identity(ownerId, subject);
    const scope = await resolveSoulBlockScope(this.host, ownerId, subject, contextRef, access);
    if (expectedScope && !sameScope(scope, expectedScope)) {
      throw new GeneralAgentError("SOUL_CONTEXT_SCOPE_MISMATCH", "当前工作块范围与原任务冻结范围已不匹配；原备注和任务保留，请回读原范围。", 403);
    }
    return { identity, scope };
  }

  async read(ownerId: string, subject: SoulSubjectRef, resolvedIdentity?: SoulIdentity,
    contextRef?: SoulMemoryContextRef, expectedScope?: SoulBlockScope): Promise<SoulBlocksView> {
    const { identity, scope } = await this.resolve(ownerId, subject, resolvedIdentity, contextRef, "read", expectedScope);
    return this.readResolved(subject, identity, scope);
  }

  private async readResolved(subject: SoulSubjectRef, identity: SoulIdentity, scope: SoulBlockScope): Promise<SoulBlocksView> {
    // Only explicit original identity anchors enter this block. Memory digests and private preferences stay on their original ports.
    const anchors = identity.protectedAnchors ?? { name: identity.name, persona: identity.persona ?? "", goal: identity.goal ?? "" };
    const content = serializeSoulData(anchors), digest = hash(content);
    const identityRevision = identity.revision ? `${identity.revision}#sha256:${digest}` : `snapshot:${digest}`;
    const identityDefinition = SOUL_BLOCK_DEFINITIONS[0], noteDefinition = soulWorkingNotesDefinition(scope);
    const snapshot = await this.memory.snapshot(scope, [logicalKey(subject)]);
    const current = snapshot.memories[0];
    const payload = current ? Payload.parse(JSON.parse(current.content)) : undefined;
    const staleRevision = snapshot.staleKeys.length ? await this.memory.headRevision(scope, logicalKey(subject)) : null;
    const staleRecord = staleRevision ? (await this.memory.history(scope, logicalKey(subject))).find(item => item.revisionId === staleRevision) : undefined;
    const stalePayload = staleRecord ? Payload.parse(JSON.parse(staleRecord.content)) : undefined;
    const identityBlock: SoulBlock = { ...identityDefinition, subject, scope, content, revisionId: identityRevision, status: "ready",
      source: { kind: "original-profile", reference: identity.sourceRef ?? `${subject.namespace}:${subject.uid}`,
        ...(identity.revision ? { revisionId: identity.revision } : {}), digest } };
    const noteBlock: SoulBlock = payload ? this.note(subject, scope, current!.revisionId, payload) : {
      ...noteDefinition, subject, scope, content: snapshot.staleKeys.length ? null : "", revisionId: staleRevision,
      status: snapshot.staleKeys.length ? "source_unavailable" : "empty",
      source: { kind: "memory-note", logicalKey: logicalKey(subject), evidence: stalePayload ? [stalePayload.source] : [] },
      ...(stalePayload ? { origin: stalePayload.origin } : {}),
    };
    // An absent editable block is the empty view until the first real save; repeated reads create no duplicates or Bot state.
    return { subject, name: identity.name, scope, identityRevision, blocks: [identityBlock, noteBlock] };
  }

  private note(subject: SoulSubjectRef, scope: SoulBlockScope, revisionId: string, payload: BlockPayload): SoulBlock {
    return { ...soulWorkingNotesDefinition(scope), subject, scope, revisionId, content: payload.content, status: "ready",
      source: { kind: "memory-note", logicalKey: logicalKey(subject), evidence: [payload.source] }, origin: payload.origin };
  }

  async write(ownerId: string, subject: SoulSubjectRef, blockId: SoulBlockId, raw: SoulBlockWrite,
    actor: SoulBlockWriteActor = {}, restoredFromRevision?: string, contextRef?: SoulMemoryContextRef,
    expectedScope?: SoulBlockScope): Promise<SoulBlock> {
    const { identity, scope } = await this.resolve(ownerId, subject, undefined, contextRef, "write", expectedScope);
    return this.writeResolved(ownerId, subject, blockId, raw, actor, identity, scope, restoredFromRevision);
  }

  private async writeResolved(ownerId: string, subject: SoulSubjectRef, blockId: SoulBlockId, raw: SoulBlockWrite,
    actor: SoulBlockWriteActor, identity: SoulIdentity, scope: SoulBlockScope, restoredFromRevision?: string): Promise<SoulBlock> {
    const definition = SOUL_BLOCK_DEFINITIONS.find(block => block.id === blockId);
    if (!definition) throw new GeneralAgentError("SOUL_BLOCK_NOT_FOUND", "块不存在", 404);
    if (!definition.editable || (actor.actor === "agent" && !definition.selfEditable)) {
      throw new GeneralAgentError("SOUL_BLOCK_PROTECTED", "原身份与手写锚点由原档案服务维护；本工具仅编辑工作备注与方法补充。", 409);
    }
    const input = SoulBlockWriteSchema.parse(raw);
    const command = `soul-block:${hash(JSON.stringify([ownerId, subject, blockId, actor.commandKey ?? randomUUID()]))}`;
    const reason = input.reason?.trim() || (restoredFromRevision ? `恢复工作备注修订 ${restoredFromRevision}` : `保存原主体的${soulWorkingNotesDefinition(scope).label}`);
    const origin: SoulBlockOrigin = { kind: restoredFromRevision ? "rollback" : actor.actor === "agent" ? "agent-edit" : "user-edit",
      actorId: ownerId, reason, basedOnRevision: input.expectedRevision,
      ...(actor.taskId ? { taskId: actor.taskId } : {}), ...(restoredFromRevision ? { restoredFromRevision } : {}) };
    const audit = { actorId: ownerId, reason, policyVersion: "soul-block-v1", ...(actor.taskId ? { taskId: actor.taskId } : {}) };
    const sourceRef = `${command}:source`;
    const sourceContent = serializeSoulData({ subject, blockId, content: input.content, origin });
    const source = await this.memory.recordSource(scope, { commandKey: sourceRef, sourceRef,
      contentHash: hash(sourceContent), contentRef: sourceRef, audit });
    const evidence: SoulBlockEvidence = { type: "source", sourceRef, revisionId: source.revisionId, contentHash: source.contentHash! };
    // JSON remains nonempty when the actual editable text is ""; no placeholder prose is fabricated.
    const payload: BlockPayload = { schemaVersion: 1, blockId: "working-notes", content: input.content, origin, source: evidence };
    const candidate = await this.memory.propose(scope, { commandKey: `${command}:proposal`, logicalKey: logicalKey(subject), kind: "note",
      content: JSON.stringify(payload), expectedRevision: input.expectedRevision, evidence: [evidence], audit });
    const accepted = await this.memory.accept(scope, { commandKey: `${command}:accept`, revisionId: candidate.revisionId, audit });
    if (accepted.status !== "accepted") {
      const latest = (await this.readResolved(subject, identity, scope)).blocks.find(block => block.id === blockId)!;
      throw new SoulBlockConflictError(subject, blockId, input, latest, candidate.revisionId);
    }
    return this.note(subject, scope, candidate.revisionId, payload);
  }

  async history(ownerId: string, subject: SoulSubjectRef, blockId: SoulBlockId,
    contextRef?: SoulMemoryContextRef, expectedScope?: SoulBlockScope): Promise<SoulBlockHistory> {
    const { identity, scope } = await this.resolve(ownerId, subject, undefined, contextRef, "read", expectedScope);
    return this.historyResolved(subject, blockId, identity, scope);
  }

  private async historyResolved(subject: SoulSubjectRef, blockId: SoulBlockId, identity: SoulIdentity,
    scope: SoulBlockScope): Promise<SoulBlockHistory> {
    const view = await this.readResolved(subject, identity, scope), block = view.blocks.find(item => item.id === blockId);
    if (!block) throw new GeneralAgentError("SOUL_BLOCK_NOT_FOUND", "块不存在", 404);
    if (block.source.kind === "original-profile") return { subject, scope: view.scope, blockId, currentRevision: block.revisionId, revisions: [] };
    const revisions = await this.memory.history(view.scope, logicalKey(subject));
    return { subject, scope: view.scope, blockId, currentRevision: block.revisionId,
      revisions: await Promise.all(revisions.map(async revision => {
        const payload = Payload.parse(JSON.parse(revision.content)), source = await this.memory.readSource(view.scope, payload.source.sourceRef);
        const available = source && !source.deleted && source.revisionId === payload.source.revisionId && source.contentHash === payload.source.contentHash;
        return { revisionId: revision.revisionId, content: payload.content, createdAt: revision.createdAt,
          origin: payload.origin, source: payload.source, sourceStatus: available ? "available" as const : "unavailable" as const };
      })) };
  }

  async readRevision(ownerId: string, subject: SoulSubjectRef, blockId: SoulBlockId, revisionId: string,
    contextRef?: SoulMemoryContextRef, expectedScope?: SoulBlockScope) {
    const { identity, scope } = await this.resolve(ownerId, subject, undefined, contextRef, "read", expectedScope);
    return this.readRevisionResolved(subject, blockId, revisionId, identity, scope);
  }

  private async readRevisionResolved(subject: SoulSubjectRef, blockId: SoulBlockId, revisionId: string,
    identity: SoulIdentity, scope: SoulBlockScope) {
    const history = await this.historyResolved(subject, blockId, identity, scope);
    const revision = history.revisions.find(item => item.revisionId === revisionId);
    if (!revision) throw new GeneralAgentError("SOUL_BLOCK_REVISION_NOT_FOUND", "该修订不属于本主体的工作块", 404);
    return { subject, scope: history.scope, blockId, ...revision };
  }

  async readSource(ownerId: string, subject: SoulSubjectRef, blockId: SoulBlockId, revisionId: string,
    contextRef?: SoulMemoryContextRef, expectedScope?: SoulBlockScope): Promise<SoulBlockSourceView> {
    const revision = await this.readRevision(ownerId, subject, blockId, revisionId, contextRef, expectedScope);
    const content = { subject, blockId, content: revision.content, origin: revision.origin };
    const available = revision.sourceStatus === "available" && hash(serializeSoulData(content)) === revision.source.contentHash;
    return { subject, blockId, revisionId, source: revision.source, status: available ? "available" : "unavailable",
      ...(available ? { content } : {}) };
  }

  async rollback(ownerId: string, subject: SoulSubjectRef, blockId: SoulBlockId, raw: SoulBlockRollback,
    actor: SoulBlockWriteActor = {}, contextRef?: SoulMemoryContextRef, expectedScope?: SoulBlockScope) {
    const { identity, scope } = await this.resolve(ownerId, subject, undefined, contextRef, "write", expectedScope);
    const input = SoulBlockRollbackSchema.parse(raw);
    const revision = await this.readRevisionResolved(subject, blockId, input.revisionId, identity, scope);
    return this.writeResolved(ownerId, subject, blockId, { content: revision.content, expectedRevision: input.expectedRevision,
      ...(input.reason === undefined ? {} : { reason: input.reason }) }, actor, identity, scope, input.revisionId);
  }
}
