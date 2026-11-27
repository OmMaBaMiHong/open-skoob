/**
 * 天梯师：从已拆出的循环与头部角色提炼境界天梯并落图谱（docs/plans/2026-10-01-remix-and-realm-ladder-design.md）。
 *
 * 拆书「全书收口」关与「补提炼」（天梯师上线前拆完的书）共用这一份：读种子 → 提炼 → 落库，
 * 落 Graph.realm_ladder（JSON）+ 力量阶梯大纲节点（outline_id='realm-ladder'）。
 */
import type { BookRealmLadders } from "@skoob/core";
import type { GraphWritePort } from "./deconstruction-masters.js";

export interface RealmLadderCycle {
  readonly title: string;
  readonly summary: string;
  readonly goal?: string;
  readonly chapterStart: number;
  readonly chapterEnd: number;
  readonly chapterRange: string;
  readonly [key: string]: unknown;
}

export type RealmLadderAnalyzer = (input: {
  readonly opening: { readonly genre: string; readonly powerSystem: string };
  readonly cycles: ReadonlyArray<RealmLadderCycle>;
  readonly majorEntities: ReadonlyArray<{ readonly name: string; readonly type: string; readonly summary: string; readonly plotWeight: number }>;
}) => Promise<BookRealmLadders | null>;

const num = (v: unknown): number => {
  const maybe = v as { toNumber?: () => number } | null;
  return typeof v === "number" ? v : typeof maybe?.toNumber === "function" ? maybe.toNumber() : Number(v ?? 0);
};

/** 已拆出的循环（补提炼用；拆书流程里直接用内存里的循环）。 */
export async function readStoredCycles(graph: GraphWritePort, graphId: string): Promise<RealmLadderCycle[]> {
  const rows = await graph.executeRead<Record<string, unknown>>(
    `MATCH (c:Cycle {graph_id: $graphId}) WHERE coalesce(c.current, true)
     RETURN coalesce(c.title,'') AS title, coalesce(c.summary,'') AS summary, coalesce(c.goal,'') AS goal,
            c.chapter_start AS start, c.chapter_end AS end
     ORDER BY c.chapter_start`,
    { graphId },
  );
  return rows.map((row) => {
    const start = num(row.start);
    const end = num(row.end);
    return { title: String(row.title), summary: String(row.summary), goal: String(row.goal), chapterStart: start, chapterEnd: end, chapterRange: `${start}-${end}` };
  }).filter((cycle) => cycle.summary);
}

/** 读种子 + 头部角色 → 提炼 → 落图谱。返回结果；`undefined` 表示提炼失败（已记 partial）。 */
export async function extractAndStoreRealmLadder(
  graph: GraphWritePort,
  graphId: string,
  cycles: ReadonlyArray<RealmLadderCycle>,
  analyze: RealmLadderAnalyzer,
  scope?: { readonly key: string; readonly sourceRevision: string; readonly chapterNumbers: readonly number[]; readonly entityNames: readonly string[] },
): Promise<BookRealmLadders | null | undefined> {
  const [seedRow] = await graph.executeRead<Record<string, unknown>>(
    `MATCH (g:Graph {graph_id: $graphId}) RETURN coalesce(g.genre,'') AS genre, coalesce(g.power_system,'') AS powerSystem,
       g.realm_ladder AS realmJson, g.realm_ladder_chapter_numbers AS realmChapterNumbers,
       g.realm_ladder_source_revision AS realmSourceRevision LIMIT 1`,
    { graphId },
  );
  const numbers = new Set(scope?.chapterNumbers);
  const canUpdateGlobal = !scope || !seedRow?.realmJson || (seedRow.realmSourceRevision === scope.sourceRevision
    && Array.isArray(seedRow.realmChapterNumbers) && seedRow.realmChapterNumbers.length > 0
    && seedRow.realmChapterNumbers.every(number => numbers.has(num(number))));
  const entityNames = scope ? new Set(scope.entityNames) : undefined;
  const heads = await graph.executeRead<Record<string, unknown>>(
    `MATCH (:Graph {graph_id: $graphId})-[:HAS_ENTITY]->(e:Entity)
     RETURN e.name AS name, coalesce(e.type,'Character') AS type, coalesce(e.summary,'') AS summary, coalesce(e.plot_weight,0) AS weight
     ORDER BY coalesce(e.plot_weight,0) DESC LIMIT 30`,
    { graphId },
  );
  const ladders = await analyze({
    opening: { genre: String(seedRow?.genre ?? ""), powerSystem: String(seedRow?.powerSystem ?? "") },
    cycles,
    majorEntities: heads.filter(row => !entityNames || entityNames.has(String(row.name)))
      .map((row) => ({ name: String(row.name ?? ""), type: String(row.type ?? ""), summary: String(row.summary ?? ""), plotWeight: num(row.weight) })),
  }).catch(async (error: unknown) => {
    if (canUpdateGlobal) await graph.executeWrite(`MATCH (g:Graph {graph_id:$graphId}) SET g.realm_ladder_state='partial', g.realm_ladder_error=$error`,
      { graphId, error: error instanceof Error ? error.message : String(error) });
    return undefined;
  });
  if (ladders === undefined) return undefined;
  if (canUpdateGlobal) await graph.executeWrite(
    `MATCH (g:Graph {graph_id: $graphId})
     SET g.realm_ladder = $json, g.realm_ladder_state = $state, g.realm_ladder_error = '', g.realm_ladder_at = datetime(),
       g.realm_ladder_chapter_numbers=$chapterNumbers, g.realm_ladder_source_revision=$sourceRevision`,
    { graphId, json: ladders ? JSON.stringify(ladders) : "", state: ladders ? "ready" : "none",
      chapterNumbers: scope?.chapterNumbers ?? null, sourceRevision: scope?.sourceRevision ?? null },
  );
  const main = ladders?.ladders.find((ladder) => ladder.role === "main");
  if (main || scope) {
    // 逆向大纲里的「力量阶梯」由天梯师产出，不再靠模型碰运气。
    await graph.executeWrite(
      `MATCH (g:Graph {graph_id: $graphId})
       MERGE (o:Outline {graph_id: $graphId, outline_id: $id})
       SET o.kind = 'power-ladder', o.title = $title, o.summary = $summary, o.payload_json = $json, o.current = true,
         o.chapter_numbers=$chapterNumbers, o.source_revision=$sourceRevision
       MERGE (g)-[:HAS_OUTLINE]->(o)`,
      { graphId, id: scope ? `${scope.key}:realm-ladder` : "realm-ladder", title: main ? `境界天梯 · ${main.name}` : "本范围未见境界天梯",
        summary: main?.tiers.map((tier) => tier.name).join(" → ") ?? "", json: JSON.stringify(ladders),
        chapterNumbers: scope?.chapterNumbers ?? null, sourceRevision: scope?.sourceRevision ?? null },
    );
  }
  return ladders;
}
