/**
 * 知识库问答的图谱端口 —— 真实 Cypher 实现。
 *
 * `@skoob/core` 的 `kb-qa` 定的是「哪个问题该查什么」，这里定的是「用什么 Cypher 查」。
 * 分开的理由：那边要能不起数据库单测决策链，这边要能对着 Neo4j 调 Cypher，
 * 两件事的迭代节奏完全不同。
 *
 * 打的是拆书八位师傅亲手落的那套节点与边（`deconstruction-masters.ts`）：
 *
 *   Graph ─HAS_ENTITY→     Entity      设定师的 14 字段档案 + 纪事师的出场统计
 *         ─HAS_CHAPTER→    Chapter     纪事师的章纲/钩子/情绪
 *         ─HAS_CYCLE→      Cycle       脉络师切的情节单元 ─COVERS→ Chapter
 *         ─HAS_ARC→        Arc         语义大卷 ─HAS_CYCLE→ Cycle
 *         ─HAS_OUTLINE→    Outline     逆向大纲
 *         ─HAS_FORESHADOW→ Foreshadow  伏笔
 *   Chapter ─FEATURES→ Entity          出场轨迹（「发展过程」的骨架）
 *
 * **每一条查询都带 graph_id。** 少了它，问《红楼》的主角会串到别的书上，
 * 而且答案照样通顺，用户根本看不出来——这种错比报错危险得多。
 */
import type {
  KbGraphPort, EntityRef, EntityDossier, TimelineEntry, RelationEdge,
  ChapterCard, StructureView, ForeshadowCard, CycleCard, ArcCard, OutlineCard,
} from "@skoob/core";

import type { CurrentCharacterProfileReader } from "./agent-profile-read.js";

export interface KbGraphDriver {
  executeRead<T>(cypher: string, params?: Record<string, unknown>): Promise<T[]>;
}

/** Neo4j 的整数走 Integer 包装，直接用会变成 "12.0" 之类。 */
function num(value: unknown): number {
  if (typeof value === "number") return value;
  if (value && typeof (value as { toNumber?: () => number }).toNumber === "function") {
    return (value as { toNumber: () => number }).toNumber();
  }
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

function maybeNum(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  return num(value);
}

const str = (value: unknown): string => (typeof value === "string" ? value : value == null ? "" : String(value));
const list = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];

/** Entity 上那些「谁都要用」的字段，抽出来免得四处抄。 */
const ENTITY_FIELDS = `
  e.name AS name, coalesce(e.type,'Character') AS type,
  coalesce(e.tier,'minor') AS tier, coalesce(e.plot_weight,0) AS plotWeight,
  coalesce(e.appearance_count,0) AS appearanceCount, e.first_chapter AS firstChapter,
  e.agent_uid AS agentUid`;

interface EntityRow {
  name: unknown; type: unknown; tier: unknown;
  plotWeight: unknown; appearanceCount: unknown; firstChapter: unknown; agentUid?: unknown;
}

const toEntityRef = (row: EntityRow): EntityRef => ({
  name: str(row.name),
  type: str(row.type),
  tier: str(row.tier),
  plotWeight: num(row.plotWeight),
  appearanceCount: num(row.appearanceCount),
  firstChapter: maybeNum(row.firstChapter),
  ...(typeof row.agentUid === "string" && row.agentUid ? {
    agentUid: row.agentUid,
    mediaRef: { agentUid: row.agentUid, href: `/api/v1/agents/${encodeURIComponent(row.agentUid)}/media` },
  } : {}),
});

export function createKbGraphPort(driver: KbGraphDriver, options: {
  readProfile?: CurrentCharacterProfileReader;
  resolveAgentUids?: (graphId: string, names: ReadonlyArray<string>) => Promise<ReadonlyArray<string>>;
} = {}): KbGraphPort {
  return {
    /**
     * 名字 → 图谱实体。
     *
     * 三档匹配，按可信度从高到低：**精确名 → 别名 → 包含**。
     * 之所以要「包含」这一档：用户打「朱慈」而书里是「朱慈烺」，精确匹配会落空。
     * 之所以不只用「包含」：两字候选（n-gram 抠出来的）拿去 CONTAINS 会捞回一堆
     * 无关角色，把真正要答的那个挤掉。所以排序上让精确与别名优先。
     */
    async resolveEntities(graphId, names) {
      const wanted = names.map((n) => n.trim()).filter(Boolean);
      if (wanted.length === 0) return [];
      const agentUids = await options.resolveAgentUids?.(graphId, wanted) ?? [];
      const rows = await driver.executeRead<EntityRow & { rank: unknown }>(
        `MATCH (:Graph {graph_id: $graphId})-[:HAS_ENTITY]->(e:Entity)
         WITH e, [x IN $names WHERE
                    e.name = x
                    OR x IN coalesce(e.aliases, [])
                    OR e.name CONTAINS x
                    OR x CONTAINS e.name] AS matched
         WHERE size(matched) > 0 OR e.agent_uid IN $agentUids
         WITH e,
              CASE
                WHEN e.agent_uid IN $agentUids OR any(x IN matched WHERE e.name = x) THEN 0
                WHEN any(x IN matched WHERE x IN coalesce(e.aliases, [])) THEN 1
                ELSE 2
              END AS rank
         RETURN ${ENTITY_FIELDS}, rank
         ORDER BY rank ASC, coalesce(e.plot_weight,0) DESC, coalesce(e.appearance_count,0) DESC
         LIMIT toInteger($limit)`,
        { graphId, names: wanted, agentUids, limit: 5 },
      );
      return rows.map(toEntityRef);
    },

    // 「主角是谁」——用户不点名时按剧情权重取头部。拆书维护 plot_weight 就是为了这一刻。
    async topEntities(graphId, limit) {
      const rows = await driver.executeRead<EntityRow>(
        `MATCH (:Graph {graph_id: $graphId})-[:HAS_ENTITY]->(e:Entity)
         WHERE coalesce(e.type,'Character') = 'Character'
         RETURN ${ENTITY_FIELDS}
         ORDER BY coalesce(e.plot_weight,0) DESC, coalesce(e.appearance_count,0) DESC
         LIMIT toInteger($limit)`,
        { graphId, limit },
      );
      return rows.map(toEntityRef);
    },

    async resolveEntityByAgentUid(graphId, agentUid) {
      const rows = await driver.executeRead<EntityRow>(
        `MATCH (:Graph {graph_id:$graphId})-[:HAS_ENTITY]->(e:Entity) WHERE e.agent_uid=$agentUid
         RETURN ${ENTITY_FIELDS} LIMIT 1`, { graphId, agentUid });
      if (rows[0]) return toEntityRef(rows[0]);
      const current = await options.readProfile?.(agentUid);
      if (current && current.current.origin !== `book:${graphId}` && current.current.graphId !== graphId) return null;
      return current ? { name: current.current.name, type: "Character", tier: current.current.tier,
        plotWeight: current.current.plotWeight, appearanceCount: 0, firstChapter: null,
        agentUid, mediaRef: current.mediaRef } : null;
    },

    async entityDossier(graphId, name, agentUid) {
      const rows = await driver.executeRead<EntityRow & Record<string, unknown>>(
        `MATCH (:Graph {graph_id: $graphId})-[:HAS_ENTITY]->(e:Entity)
         WHERE CASE WHEN $agentUid IS NULL THEN e.name=$name ELSE e.agent_uid=$agentUid END
         RETURN ${ENTITY_FIELDS},
                coalesce(e.agent_type,'') AS agentType, coalesce(e.summary,'') AS summary,
                coalesce(e.persona,'') AS persona, coalesce(e.appearance,'') AS appearance,
                coalesce(e.bio,'') AS bio, coalesce(e.goal,'') AS goal,
                coalesce(e.conflict,'') AS conflict, coalesce(e.abilities,'') AS abilities,
                coalesce(e.relationships,'') AS relationships, coalesce(e.growth,'') AS growth,
                coalesce(e.flow_tags,[]) AS flowTags, coalesce(e.aliases,[]) AS aliases
         LIMIT 1`,
        { graphId, name, agentUid: agentUid ?? null },
      );
      const row = rows[0];
      const uid = agentUid || (row ? str(row.agentUid) : "");
      const current = uid && options.readProfile ? await options.readProfile(uid, row ? { ...row, uid } : undefined) : null;
      if (!row && (!current || current.current.origin !== `book:${graphId}` && current.current.graphId !== graphId)) return null;
      const profile = current?.profile ?? row!;
      const value = (key: string) => str(profile[key]);
      return {
        ...(row ? toEntityRef(row) : { name, type: "Character", tier: "", plotWeight: 0, appearanceCount: 0, firstChapter: null }),
        ...(current ? { name: current.current.name, agentUid: current.agentUid, mediaRef: current.mediaRef,
          profile: current.profile, media: current.media, tier: value("tier"), plotWeight: num(profile.plotWeight) } : {}),
        agentType: value("agentType"), summary: current
          ? str(current.current.profileExtra?.summary) || current.current.bio || current.current.persona || value("summary") : value("summary"),
        persona: value("persona"), appearance: value("appearance"),
        bio: value("bio"), goal: value("goal"), conflict: value("conflict"),
        abilities: value("abilities"), relationships: value("relationships"), growth: value("growth"),
        flowTags: list(profile.flowTags), aliases: list(profile.aliases),
      } satisfies EntityDossier;
    },

    /**
     * 出场轨迹 —— 「发展过程」的骨架。
     *
     * **必须按章号升序**，而且长书要抽样：主角能出场上千章，全塞进上下文既爆预算
     * 又让模型抓不住重点。抽样规则是「保两头 + 中间按爽点强度挑」——开头结尾是
     * 弧线的锚点，中间挑高潮章，因为角色的转折都发生在那儿。
     */
    async entityTimeline(graphId, name, limit, agentUid) {
      const rows = await driver.executeRead<Record<string, unknown>>(
        `MATCH (:Graph {graph_id: $graphId})-[:HAS_ENTITY]->(e:Entity)
         WHERE CASE WHEN $agentUid IS NULL THEN e.name=$name ELSE e.agent_uid=$agentUid END
         MATCH (c:Chapter {graph_id: $graphId})-[:FEATURES]->(e)
         OPTIONAL MATCH (cy:Cycle {graph_id: $graphId})-[:COVERS]->(c) WHERE coalesce(cy.current,true)
         WITH c, head(collect(cy.title)) AS cycleTitle
         RETURN c.number AS number, coalesce(c.title,'') AS title,
                coalesce(c.summary,'') AS summary,
                c.emotion_intensity AS emotion,
                coalesce(c.climax_level,'none') AS climax,
                coalesce(cycleTitle,'') AS cycleTitle
         ORDER BY c.number ASC`,
        { graphId, name, agentUid: agentUid ?? null },
      );
      const all: TimelineEntry[] = rows.map((row) => ({
        chapter: num(row.number),
        chapterTitle: str(row.title),
        summary: str(row.summary),
        emotionIntensity: maybeNum(row.emotion),
        climaxLevel: str(row.climax),
        cycleTitle: str(row.cycleTitle) || null,
      }));
      return sampleTimeline(all, limit);
    },

    async entityRelations(graphId, name, agentUid) {
      const rows = await driver.executeRead<Record<string, unknown>>(
        // 两头各走 (graph_id,name) 复合索引；原来「a.name = $name OR b.name = $name」只能扫全库实体。
        `CALL {
           MATCH (a:Entity {graph_id: $graphId})-[r]->(b:Entity {graph_id: $graphId})
           WHERE CASE WHEN $agentUid IS NULL THEN a.name=$name ELSE a.agent_uid=$agentUid END RETURN a, r, b
           UNION
           MATCH (a:Entity {graph_id: $graphId})-[r]->(b:Entity {graph_id: $graphId})
           WHERE CASE WHEN $agentUid IS NULL THEN b.name=$name ELSE b.agent_uid=$agentUid END RETURN a, r, b
         }
         RETURN a.name AS from, type(r) AS type, b.name AS to,
                coalesce(r.description, r.summary, '') AS description
         LIMIT toInteger($limit)`,
        { graphId, name, agentUid: agentUid ?? null, limit: 40 },
      );
      return rows.map((row) => ({
        from: str(row.from), type: str(row.type), to: str(row.to),
        description: str(row.description),
      } satisfies RelationEdge));
    },

    async structure(graphId) {
      const [head, arcs, cycles, outlines, counts] = await Promise.all([
        driver.executeRead<Record<string, unknown>>(
          `MATCH (g:Graph {graph_id: $graphId})
           RETURN coalesce(g.genre,'') AS genre, coalesce(g.gold_finger,'') AS goldFinger,
                  coalesce(g.worldview_seed,'') AS seed,
                  coalesce(g.story_frame,'') AS storyFrame,
                  coalesce(g.book_rules,'') AS bookRules,
                  coalesce(g.core_conflict,'') AS coreConflict,
                  coalesce(g.protagonist,'') AS protagonist,
                  coalesce(g.antagonist,'') AS antagonist LIMIT 1`,
          { graphId },
        ),
        driver.executeRead<Record<string, unknown>>(
          `MATCH (:Graph {graph_id: $graphId})-[:HAS_ARC]->(v:Arc) WHERE coalesce(v.current,true)
           RETURN coalesce(v.name,'') AS name, coalesce(v.title,'') AS title,
                  coalesce(v.goal,'') AS goal, coalesce(v.chapter_range,'') AS range,
                  coalesce(v.region,'') AS region, coalesce(v.position,0) AS position,
                  coalesce(v.stage_goal,'') AS stageGoal,
                  coalesce(v.core_conflict,'') AS coreConflict,
                  coalesce(v.start_state,'') AS startState,
                  coalesce(v.end_state,'') AS endState,
                  coalesce(v.turning_point,'') AS turningPoint,
                  coalesce(v.remaining_goal,'') AS remainingGoal
           ORDER BY position ASC`,
          { graphId },
        ),
        driver.executeRead<Record<string, unknown>>(
          `MATCH (:Graph {graph_id: $graphId})-[:HAS_CYCLE]->(c:Cycle) WHERE coalesce(c.current,true)
           RETURN coalesce(c.title,'') AS title, coalesce(c.summary,'') AS summary,
                  coalesce(c.goal,'') AS goal, c.chapter_start AS start, c.chapter_end AS end,
                  coalesce(c.boundary_reason,'') AS reason, coalesce(c.position,0) AS position,
                  coalesce(c.core_conflict,'') AS coreConflict,
                  coalesce(c.start_state,'') AS startState,
                  coalesce(c.end_state,'') AS endState,
                  coalesce(c.escalations,'') AS escalations,
                  coalesce(c.midpoint_reversal,'') AS midpointReversal,
                  coalesce(c.climax,'') AS climax,
                  coalesce(c.settlement,'') AS settlement,
                  coalesce(c.next_hook,'') AS nextHook
           ORDER BY position ASC`,
          { graphId },
        ),
        driver.executeRead<Record<string, unknown>>(
          `MATCH (:Graph {graph_id: $graphId})-[:HAS_OUTLINE]->(o:Outline) WHERE coalesce(o.current,true)
           RETURN coalesce(o.kind,'') AS kind, coalesce(o.title,'') AS title,
                  coalesce(o.summary,'') AS summary`,
          { graphId },
        ),
        driver.executeRead<{ n: unknown }>(
          `MATCH (:Graph {graph_id: $graphId})-[:HAS_CHAPTER]->(c:Chapter) RETURN count(c) AS n`,
          { graphId },
        ),
      ]);
      return {
        genre: str(head[0]?.genre),
        goldFinger: str(head[0]?.goldFinger),
        worldviewSeed: str(head[0]?.seed),
        storyFrame: str(head[0]?.storyFrame),
        bookRules: str(head[0]?.bookRules),
        coreConflict: str(head[0]?.coreConflict),
        protagonist: str(head[0]?.protagonist),
        antagonist: str(head[0]?.antagonist),
        chapterCount: num(counts[0]?.n),
        arcs: arcs.map((row) => ({
          name: str(row.name), title: str(row.title), goal: str(row.goal),
          chapterRange: str(row.range), region: str(row.region),
          stageGoal: str(row.stageGoal), coreConflict: str(row.coreConflict),
          startState: str(row.startState), endState: str(row.endState),
          turningPoint: str(row.turningPoint), remainingGoal: str(row.remainingGoal),
        } satisfies ArcCard)),
        cycles: cycles.map((row) => ({
          title: str(row.title), summary: str(row.summary), goal: str(row.goal),
          chapterStart: num(row.start), chapterEnd: num(row.end),
          boundaryReason: str(row.reason),
          coreConflict: str(row.coreConflict), startState: str(row.startState),
          endState: str(row.endState), escalations: str(row.escalations),
          midpointReversal: str(row.midpointReversal), climax: str(row.climax),
          settlement: str(row.settlement), nextHook: str(row.nextHook),
        } satisfies CycleCard)),
        outlines: outlines.map((row) => ({
          kind: str(row.kind), title: str(row.title), summary: str(row.summary),
        } satisfies OutlineCard)),
      } satisfies StructureView;
    },

    async chapters(graphId, numbers) {
      if (numbers.length === 0) return [];
      const rows = await driver.executeRead<Record<string, unknown>>(
        `MATCH (:Graph {graph_id: $graphId})-[:HAS_CHAPTER]->(c:Chapter)
         WHERE c.number IN [x IN $numbers | toInteger(x)]
         OPTIONAL MATCH (c)-[:FEATURES]->(e:Entity)
         WITH c, collect(DISTINCT e.name) AS cast
         RETURN c.number AS number, coalesce(c.title,'') AS title,
                coalesce(c.summary,'') AS summary, coalesce(c.hooks,[]) AS hooks,
                coalesce(c.events,[]) AS events, cast,
                coalesce(c.purpose,'') AS purpose,
                coalesce(c.state_changes,[]) AS stateChanges,
                coalesce(c.next_bridge,'') AS nextBridge
         ORDER BY c.number ASC`,
        { graphId, numbers: [...numbers] },
      );
      return rows.map((row) => ({
        number: num(row.number), title: str(row.title), summary: str(row.summary),
        hooks: list(row.hooks), events: list(row.events), cast: list(row.cast),
        purpose: str(row.purpose), stateChanges: list(row.stateChanges),
        nextBridge: str(row.nextBridge),
      } satisfies ChapterCard));
    },

    /**
     * 伏笔。传了 entityName 就只回提到该角色的——伏笔文本里直接搜名字，
     * 因为伏笔没有连到 Entity 的边（脉络师只写节点属性）。
     */
    async foreshadows(graphId, entityName) {
      const rows = await driver.executeRead<Record<string, unknown>>(
        `MATCH (:Graph {graph_id: $graphId})-[:HAS_FORESHADOW]->(x:Foreshadow)
         ${entityName
           ? `WHERE coalesce(x.title,'') CONTAINS $name
                 OR coalesce(x.setup,'') CONTAINS $name
                 OR coalesce(x.payoff,'') CONTAINS $name`
           : ""}
         RETURN coalesce(x.title,'') AS title, coalesce(x.setup,'') AS setup,
                coalesce(x.payoff,'') AS payoff, coalesce(x.status,'') AS status,
                x.chapter_start AS start, x.chapter_end AS end
         ORDER BY coalesce(x.chapter_start, 999999) ASC
         LIMIT toInteger($limit)`,
        { graphId, limit: 30, ...(entityName ? { name: entityName } : {}) },
      );
      return rows.map((row) => ({
        title: str(row.title), setup: str(row.setup), payoff: str(row.payoff),
        status: str(row.status),
        chapterStart: maybeNum(row.start), chapterEnd: maybeNum(row.end),
      } satisfies ForeshadowCard));
    },
  };
}

/**
 * 长轨迹抽样：保头尾 + 中间挑高潮章。
 *
 * 直接 `slice(0, limit)` 会把主角后期的所有转折全砍掉，答出来的「发展过程」
 * 停在第 40 章——这是最容易犯又最难发现的错，因为答案看起来完全正常。
 */
export function sampleTimeline(
  all: ReadonlyArray<TimelineEntry>,
  limit: number,
): ReadonlyArray<TimelineEntry> {
  if (all.length <= limit || limit <= 0) return all;

  const keep = new Set<number>();
  const head = Math.max(1, Math.floor(limit * 0.2));
  const tail = Math.max(1, Math.floor(limit * 0.2));
  for (let i = 0; i < head; i += 1) keep.add(i);
  for (let i = all.length - tail; i < all.length; i += 1) keep.add(i);

  // 中间段按爽点强度排优先级——角色的转折都发生在高潮章。
  const weight = (entry: TimelineEntry): number =>
    (entry.climaxLevel === "large" ? 100 : entry.climaxLevel === "medium" ? 50 : 0)
    + (entry.emotionIntensity ?? 0);

  const middle = all
    .map((entry, index) => ({ entry, index }))
    .filter(({ index }) => !keep.has(index))
    .sort((a, b) => weight(b.entry) - weight(a.entry) || a.index - b.index);

  for (const { index } of middle) {
    if (keep.size >= limit) break;
    keep.add(index);
  }
  // 挑完再按章号排回去——顺序错了「发展过程」就讲反了。
  return [...keep].sort((a, b) => a - b).map((index) => all[index]!);
}
