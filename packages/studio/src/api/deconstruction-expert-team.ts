import { normalizeAgentKind } from "@skoob/engine-contracts";
import { randomUUID } from "node:crypto";
import { readSourceRow, queryStrict, upsertAgent, agentUid, bindAgentToBook } from "@skoob/core/db";
import type { GraphWritePort } from "./deconstruction-masters.js";

/** 图谱保留拆书事实；PG 名册供智能体列表和召唤读取。分批完成即可同步，无需发布整书。 */
export async function syncDeconstructionExpertTeam(graph: GraphWritePort, slug: string, graphId = slug): Promise<number> {
  const source = await readSourceRow(slug);
  const owners = source ? [] : await queryStrict<{ creator_user_id: string | null }>(
    "SELECT creator_user_id FROM asset WHERE type='book' AND slug=$1", [slug]);
  // 不给来源不明的图谱制造一份无主名册。
  if (!source && !owners.length) throw new Error(`拆书专家团缺少母本归属：${slug}`);
  const ownerUserId = source?.ownerUserId ?? owners[0]?.creator_user_id ?? null;
  const bookId = source?.sourceId ?? slug;
  const rows = await graph.executeRead<{ nodeId: string; entity: Record<string, unknown> }>(
    `MATCH (:Graph {graph_id:$graphId})-[:HAS_ENTITY]->(e:Entity)
     WHERE e.name IS NOT NULL AND e.name <> '' RETURN elementId(e) AS nodeId, properties(e) AS entity`, { graphId });
  const legacy = new Set((await queryStrict<{ uid: string }>("SELECT uid FROM agent WHERE origin=$1", [`book:${graphId}`])).map(r => r.uid));
  const uids = rows.map(r => r.entity.agent_uid).filter((uid): uid is string => typeof uid === "string" && Boolean(uid));
  const claimed = new Set(uids);
  if (claimed.size !== uids.length) throw new Error("图谱 UID 不唯一，停止名册同步");
  const names = new Map<string, number>();
  for (const { entity } of rows) {
    if (typeof entity.name === "string") names.set(entity.name, (names.get(entity.name) ?? 0) + 1);
  }
  let count = 0;
  for (const { nodeId, entity: e } of rows) {
    const str = (key: string) => typeof e[key] === "string" ? e[key] as string : "";
    const kind = normalizeAgentKind(str("type") || "concept");
    const hasProfile = ["persona", "bio", "summary", "goal", "abilities", "profile_extra"].some(key => str(key).trim());
    if (!str("name").trim() || (kind !== "character" && !hasProfile)) continue;
    const record = (value: unknown): Record<string, unknown> => {
      if (typeof value === "string") { try { const parsed: unknown = JSON.parse(value); return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string,unknown> : {}; } catch { return {}; } }
      return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string,unknown> : {};
    };
    let refs: unknown = e.source_asset_refs ?? e.sourceAssetRefs;
    if (typeof refs === "string") { try { refs = JSON.parse(refs); } catch { refs = []; } }
    let uid = str("agent_uid");
    if (!uid) {
      // 仅首次迁移旧图谱时承接旧 UID；之后身份固定在图谱，不再由名字生成。
      const oldUid = agentUid(`book:${graphId}`, str("name"));
      uid = names.get(str("name")) === 1 && legacy.has(oldUid) && !claimed.has(oldUid) ? oldUid : `a_${randomUUID()}`;
      if (!nodeId) throw new Error("拆书档案缺少图谱节点标识，不能按名字代替身份");
      await graph.executeWrite(`MATCH (e:Entity {graph_id:$graphId}) WHERE elementId(e)=$nodeId
        SET e.agent_uid=coalesce(e.agent_uid,$uid)`, { graphId, nodeId, uid });
      // 同一个节点同时被另一条同步绑定时，使用实际保存的 UID。
      const saved = await graph.executeRead<{ uid: string }>(`MATCH (e:Entity {graph_id:$graphId})
        WHERE elementId(e)=$nodeId RETURN e.agent_uid AS uid`, { graphId, nodeId });
      if (!saved[0]?.uid) throw new Error("拆书档案身份未保存，停止名册同步");
      uid = saved[0].uid;
    }
    claimed.add(uid);
    const saved = await upsertAgent({ uid, origin: `book:${graphId}`, graphId, ownerUserId, name: str("name"), status: "active",
      kind, agentType: str("agent_type"), tier: str("tier"),
      plotWeight: Number(e.plot_weight) || 0, persona: str("persona"), bio: str("bio"), appearance: str("appearance"),
      goal: str("goal"), conflict: str("conflict"), abilities: str("abilities"), relationships: str("relationships"),
      profileExtra: record(e.profile_extra ?? e.profile_extra_json ?? e.profileExtra), fieldStates: record(e.field_states) as Record<string,string>,
      sourceAssetRefs: [...(Array.isArray(refs) ? refs : []), {graphId, entityId: str("entity_uid") || nodeId}], sourceRevision: source?.canonicalSha256,
      growth: str("growth"), behavior: str("behavior"), flowTags: Array.isArray(e.flow_tags) ? e.flow_tags.filter((v): v is string => typeof v === "string") : [],
    });
    await bindAgentToBook({ uid: saved.uid, bookId, role: "cast" });
    count++;
  }
  await queryStrict("UPDATE asset SET agent_count=$2 WHERE type='book' AND slug=$1", [slug, count]);
  return count;
}
