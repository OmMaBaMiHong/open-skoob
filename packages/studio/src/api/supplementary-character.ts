import { agentUid, canWriteBook, getAgent, readBookAgentProfiles, upsertAgent, upsertAndBindBookProfile, type AgentUpsertInput } from "@skoob/core/db";
import { ApiError } from "./errors.js";

type Scope = { origin: string; bookId?: string };
type Source = { kind: string; id: string | number };

export async function supplementaryCharacterScope(ownerId: string, origin: string, source?: Source): Promise<Scope> {
  if (source?.kind === "book" && await canWriteBook(String(source.id), ownerId)) {
    return { origin: `book:${source.id}`, bookId: String(source.id) };
  }
  return { origin };
}

export async function ensureSupplementaryCharacter(input: {
  ownerId: string; scope: Scope; name: string; evidence?: string; tags?: readonly string[];
  profile?: Pick<AgentUpsertInput, "persona" | "goal" | "conflict" | "behavior" | "appearance">;
  assertActive?: () => Promise<void>;
}) {
  const { ownerId, scope, name, evidence, tags = [], assertActive } = input;
  const known = scope.bookId ? await readBookAgentProfiles(scope.bookId, { names: [name], fresh: true }) : [];
  const active = known.filter(role => role.kind === "character" && role.status !== "archived");
  if (active.length > 1) throw new ApiError(422, "CHARACTER_IDENTITY_AMBIGUOUS", `「${name}」在原著有多个角色，请按 UID 选定。`);
  const uid = active[0]?.uid ?? agentUid(scope.origin, name);
  const existing = active[0] ?? await getAgent(uid);
  if (existing && existing.ownerUserId !== ownerId) {
    if (active[0]) return { agent: existing, reused: true };
    throw new ApiError(404, "RESOURCE_NOT_FOUND", "角色不存在或无权访问。");
  }
  const passerby = /路人|行人|群众演员/u.test(name);
  const flowTags = [...new Set([
    ...(existing?.flowTags ?? []), passerby ? "路人" : "配角",
    ...(/警察|警员|干警|民警|刑警|交警|警官/u.test(name) ? ["警察"] : []),
    ...(/法医/u.test(name) ? ["法医"] : []),
    ...tags.map(tag => tag.trim()).filter(Boolean),
  ])];
  if (existing && existing.flowTags?.length === flowTags.length && existing.status !== "archived") {
    return { agent: existing, reused: true };
  }
  const record = existing ? { uid, origin: existing.origin, name: existing.name, flowTags }
    : { ...input.profile, uid, origin: scope.origin, graphId: scope.origin, name, ownerUserId: ownerId, kind: "character" as const,
      status: "active" as const, agentType: passerby ? "background" : "supporting", tier: "minor", bio: evidence, flowTags };
  await assertActive?.();
  const agent = scope.bookId
    ? await upsertAndBindBookProfile({ ...record, bookId: scope.bookId, role: "cast", assertActive })
    : await upsertAgent(record);
  return { agent, reused: Boolean(existing) };
}
