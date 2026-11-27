/**
 * 图谱 → BookTemplateData —— 新流程的发布装配器。
 *
 * 发布链此前整个建立在老流程的产物文件上（novel-skill.json 由老流程写，
 * 新流程不写），于是验收师永远看到「专家团 0 位、blob_key 空」。
 * 这里从**图谱回读**装配 BookTemplateData，喂给已有的
 * `publishUnifiedBookSkill`（写书/拆书同一个发布函数）——发布链从此
 * 与老流程无关，事实源只有图谱和索引。
 *
 * 装配遵守两条既定纪律：
 *   1. **逐条打捞，不整批拒**：一个实体档案不合 AgentCard 的严格校验
 *      （字段缺失或类型不符），跳过并记名，不废掉整支专家团。
 *   2. **不编造**：schema 要求 min(1) 而图谱确实没有的字段，填显式的
 *      「未提取」占位——诚实的占位好过瞎编的内容。
 */
import {
  BookTemplateDataSchema, AgentCardSchema, clampPlotWeight, tianwangDeconstructionVolumes,
  type BookTemplateData, type AgentCard, type TianwangLicense,
} from "@skoob/core";
import type { TianwangNovelIndex } from "@skoob/engine-contracts";

interface GraphReadPort {
  executeRead<T>(cypher: string, params?: Record<string, unknown>): Promise<T[]>;
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const list = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && Boolean(x)) : [];
const num = (v: unknown): number => {
  if (typeof v === "number") return v;
  const maybe = v as { toNumber?: () => number } | null;
  return typeof maybe?.toNumber === "function" ? maybe.toNumber() : Number(v ?? 0);
};
/** 显式占位：图谱确实没有时的诚实标记，不是编的内容。 */
const orMark = (v: string, mark = "未提取"): string => (v.trim() ? v : mark);

/** 书级事实（文风 / 世界观 / 题材）：Graph 节点上的属性。发布装配与母本查询共用。 */
export const GRAPH_BOOK_FACTS_CYPHER = `MATCH (g:Graph {graph_id: $graphId})
       RETURN coalesce(g.genre,'') AS genre, coalesce(g.style,'{}') AS style,
              coalesce(g.genre_label,'') AS genreLabel, coalesce(g.first_hook,'{}') AS firstHook,
              coalesce(g.era,'') AS era, coalesce(g.power_system,'') AS powerSystem,
              coalesce(g.worldview_seed,'') AS seed, coalesce(g.worldview_json,'{}') AS worldviewJson,
              coalesce(g.story_frame,'') AS storyFrame,
              coalesce(g.book_rules,'') AS bookRules,
              coalesce(g.world_settings,'') AS worldSettings,
              coalesce(g.core_conflict,'') AS coreConflict LIMIT 1`;

export function styleFromGraphFacts(g: Record<string, unknown>): BookTemplateData["style"] {
  const style = safeJson(str(g.style));
  const hook = safeJson(str(g.firstHook));
  return {
    ...style,
    perspective: str(style.perspective),
    narrativeDistance: str(style.narrativeDistance),
    proseRhythm: str(style.proseRhythm),
    // 开卷师量的是 dialogueDensity；模板 schema 的字段叫 dialoguePattern——同一含义。
    dialoguePattern: str(style.dialoguePattern) || str(style.dialogueDensity),
    suspensePattern: [str(style.suspensePattern), str(hook.text)
      ? `开篇写法：${str(hook.type) || "普通"}（第${num(hook.chapter)}章）：${str(hook.text)}` : ""].filter(Boolean).join("\n"),
  };
}

export function worldviewFromGraphFacts(g: Record<string, unknown>): BookTemplateData["worldview"] {
  const worldview = safeJson(str(g.worldviewJson));
  return {
    ...worldview,
    era: str(g.era) || str(worldview.era),
    setting: str(g.worldSettings) || str(worldview.setting) || str(g.seed),
    socialOrder: str(worldview.socialOrder),
    powerSystem: str(g.powerSystem) || str(worldview.powerSystem),
    // bookRules 是一段文本，schema 要 string[]——按行/分号拆，空段丢弃。
    hardRules: str(g.bookRules).split(/[\n；;]/).map((s) => s.trim()).filter(Boolean),
    coreConflict: str(g.coreConflict),
  };
}

export async function buildBookDataFromGraph(input: {
  readonly graph: GraphReadPort;
  readonly graphId: string;
  readonly index: TianwangNovelIndex;
  readonly title: string;
  readonly author: string;
  readonly license: TianwangLicense;
}): Promise<BookTemplateData> {
  const { graph, graphId } = input;

  const [graphRows, cycleRows, outlineRows, entityRows, relationRows, chapterRows] = await Promise.all([
    graph.executeRead<Record<string, unknown>>(GRAPH_BOOK_FACTS_CYPHER, { graphId }),
    graph.executeRead<Record<string, unknown>>(
      `MATCH (:Graph {graph_id: $graphId})-[:HAS_CYCLE]->(c:Cycle) WHERE coalesce(c.current,true)
       RETURN c.cycle_id AS id, coalesce(c.title,'') AS title, coalesce(c.summary,'') AS summary,
              coalesce(c.goal,'') AS goal, coalesce(c.core_conflict,'') AS coreConflict,
              coalesce(c.escalations,'') AS escalations,
              coalesce(c.midpoint_reversal,'') AS reversal,
              coalesce(c.climax,'') AS climax, coalesce(c.settlement,'') AS settlement,
              c.chapter_start AS start, c.chapter_end AS end,
              coalesce(c.position,0) AS position, coalesce(c.brief_json,'{}') AS briefJson
       ORDER BY position ASC`,
      { graphId },
    ),
    graph.executeRead<Record<string, unknown>>(
      `MATCH (:Graph {graph_id: $graphId})-[:HAS_OUTLINE]->(o:Outline) WHERE coalesce(o.current,true)
       RETURN o.outline_id AS id, coalesce(o.kind,'') AS kind,
              coalesce(o.title,'') AS title, coalesce(o.summary,'') AS summary, coalesce(o.payload_json,'{}') AS payloadJson`,
      { graphId },
    ),
    graph.executeRead<Record<string, unknown>>(
      `MATCH (:Graph {graph_id: $graphId})-[:HAS_ENTITY]->(e:Entity)
       RETURN e.name AS name, coalesce(e.type,'Character') AS type, coalesce(e.type_label,'') AS typeLabel,
              coalesce(e.tier,'minor') AS tier, coalesce(e.agent_type,e.agentType,'') AS agentType,
              coalesce(e.summary,'') AS summary, coalesce(e.persona,'') AS persona,
              coalesce(e.appearance,'') AS appearance, coalesce(e.bio,'') AS bio,
              coalesce(e.goal,'') AS goal, coalesce(e.conflict,'') AS conflict,
              coalesce(e.abilities,'') AS abilities,
              coalesce(e.relationships,'') AS relationships,
              coalesce(e.growth,'') AS growth, coalesce(e.profile_extra,e.profile_extra_json,e.profileExtra,'{}') AS profileExtra,
              coalesce(e.plot_weight,0) AS plotWeight,
              coalesce(e.flow_tags,[]) AS flowTags`,
      { graphId },
    ),
    graph.executeRead<Record<string, unknown>>(
      `MATCH (:Graph {graph_id: $graphId})-[:HAS_ENTITY]->(a:Entity)-[r]->(b:Entity {graph_id: $graphId})
       RETURN a.name AS from, type(r) AS type, coalesce(r.kind,'') AS rawKind, b.name AS to,
              coalesce(r.summary,'') AS evidence, coalesce(r.evidence_summaries,[]) AS evidenceSummaries`,
      { graphId },
    ),
    graph.executeRead<Record<string, unknown>>(
      `MATCH (:Graph {graph_id: $graphId})-[:HAS_CHAPTER]->(c:Chapter)
       WHERE c.summary IS NOT NULL AND c.summary <> ''
       RETURN c.number AS number, coalesce(c.title,'') AS title,
              coalesce(c.summary,'') AS summary, coalesce(c.events,[]) AS events,
              coalesce(c.hooks,[]) AS hooks, coalesce(c.rhythm,'') AS rhythm, coalesce(c.card_payload_json,'{}') AS cardPayloadJson
       ORDER BY c.number ASC`,
      { graphId },
    ),
  ]);

  const g = graphRows[0] ?? {};

  /* ── 专家团：逐条打捞 ──
     AgentCard 只核验结构与身份，新类型和部分档案完整保留。
     不合结构的跳过记名，不废全团。 */
  const agents: AgentCard[] = [];
  const skippedAgents: string[] = [];
  for (const row of entityRows) {
    const type = str(row.type);
    const agentType = str(row.agentType) || type;
    const candidate = {
      ...safeJson(str(row.profileExtra)),
      tier: str(row.tier) === "major" ? "major" : "minor",
      name: str(row.name),
      type: agentType,
      persona: str(row.persona),
      appearance: str(row.appearance),
      bio: str(row.bio),
      goal: str(row.goal),
      conflict: str(row.conflict),
      abilities: str(row.abilities),
      relationships: str(row.relationships),
      ...(str(row.growth) ? { growth: str(row.growth) } : {}),
      plot_weight: clampPlotWeight(num(row.plotWeight)) ?? 0,
      ...(list(row.flowTags).length > 0 ? { flow_tags: list(row.flowTags) } : {}),
    };
    const parsed = AgentCardSchema.safeParse(candidate);
    if (parsed.success) agents.push(parsed.data);
    else skippedAgents.push(`${candidate.name}（${parsed.error.issues[0]?.path.join(".")}）`);
  }
  if (skippedAgents.length > 0) {
    console.warn(
      `[拆书·发布] ${graphId}：${skippedAgents.length} 位实体档案不合智能体卡校验被跳过`
      + `——${skippedAgents.slice(0, 3).join("；")}${skippedAgents.length > 3 ? " 等" : ""}`,
    );
  }

  return BookTemplateDataSchema.parse({
    origin: "deconstructed",
    graphId,
    title: input.title,
    author: input.author,
    license: input.license,
    genre: orMark(str(g.genreLabel) || str(g.genre), "other"),
    synopsis: str(g.storyFrame) || str(g.seed),
    style: styleFromGraphFacts(g),
    worldview: worldviewFromGraphFacts(g),
    volumes: tianwangDeconstructionVolumes(input.index).map((v: { number: number; title: string; summary: string; chapterStart: number; chapterEnd: number }) => ({
      number: v.number, title: v.title, summary: v.summary,
      chapterStart: v.chapterStart, chapterEnd: v.chapterEnd,
    })),
    cycles: cycleRows.map((row) => ({
      ...safeJson(str(row.briefJson)),
      id: str(row.id) || `cycle-${num(row.start)}-${num(row.end)}`,
      title: orMark(str(row.title)),
      goal: str(row.goal),
      // 模板的 pressure/reversal/climax/payoff 对应循环的
      // 升级过程/中点反转/高潮/结算——同一个故事结构，两套字段名。
      pressure: str(row.escalations) || str(row.coreConflict),
      reversal: str(row.reversal),
      climax: str(row.climax),
      payoff: str(row.settlement),
      chapterStart: num(row.start), chapterEnd: num(row.end),
    })),
    agents,
    settings: entityRows
      .filter((row) => str(row.name))
      .map((row) => ({
        ...safeJson(str(row.profileExtra)),
        name: str(row.name),
        domain: str(row.type).toLowerCase(),
        content: [str(row.typeLabel) ? `设定分类：${str(row.typeLabel)}` : "", str(row.summary)].filter(Boolean).join("\n"),
      })),
    chapterCards: chapterRows
      .filter((row) => str(row.summary))
      .map((row) => ({
        ...safeJson(str(row.cardPayloadJson)),
        number: num(row.number), title: str(row.title), summary: str(row.summary),
        events: list(row.events), hooks: list(row.hooks), rhythm: str(row.rhythm),
      })),
    outlines: outlineRows
      .filter((row) => str(row.kind))
      .map((row) => ({
        ...safeJson(str(row.payloadJson)),
        id: str(row.id) || str(row.kind),
        kind: str(row.kind), title: str(row.title) || str(row.kind), summary: str(row.summary),
      })),
    relations: relationRows
      .filter((row) => str(row.from) && str(row.to) && (str(row.rawKind) || str(row.type)))
      .map((row) => ({
        from: str(row.from), to: str(row.to), type: str(row.rawKind) || str(row.type),
        chapters: [], evidence: list(row.evidenceSummaries).length ? list(row.evidenceSummaries).join("\n") : str(row.evidence),
      })),
    index: input.index,
  });
}

function safeJson(raw: string): Record<string, string> {
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === "object" ? (v as Record<string, string>) : {};
  } catch {
    return {};
  }
}
