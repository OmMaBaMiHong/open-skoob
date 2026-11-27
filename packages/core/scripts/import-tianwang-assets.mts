/**
 * 把库里的拆书产物（novel-skill.json）装进 Neo4j 图谱 + 登记 book_catalog。
 *
 * 背景：一本预置模板书被标「已拆」的依据是 asset 表里的拆书 Skill 产物，
 * 但产物只躺在 JSON 里——详情页的图谱/资产/档案全部读 Neo4j
 * （(:Graph {graph_id})-[:HAS_*]），不装进去，点开就是空的。
 *
 * 用法（幂等，可重复跑；先删同 graph_id 旧图再导入）：
 *   cd /Users/wade/work-space/skoob && npx tsx --env-file=.env scripts/import-tianwang-assets.mts [slug]
 * 不传 slug 就导入库里所有 novel-source 产物能对上模板书的那几本。
 */
import { Pool } from "pg";
import neo4j from "neo4j-driver";

const slugArg = process.argv[2];

const pg = new Pool({ connectionString: process.env.SKOOB_DATABASE_URL });
const driver = neo4j.driver(
  process.env.SKOOB_NEO4J_URI ?? "bolt://127.0.0.1:7687",
  neo4j.auth.basic(process.env.SKOOB_NEO4J_USER ?? "neo4j", process.env.SKOOB_NEO4J_PASSWORD ?? ""),
);

/** skill JSON 产物 → 详情页 Cypher 认的 Entity 类型。 */
const TYPE_MAP: Readonly<Record<string, string>> = {
  character: "Character", faction: "Organization", location: "Location",
  artifact: "Artifact", rule: "Rule", resource: "Resource",
};
/** 拆书关系 → 详情页关系词典（REL_ZH）里认的类型。 */
const REL_MAP: Readonly<Record<string, string>> = {
  ally: "ALLIED_WITH", rival: "HOSTILE_TO", mentor: "MENTORS",
  romance: "LOVES", sibling: "KIN_OF",
};

interface SkillDoc {
  sourceBookId: string;
  graph: {
    nodes: Array<{ id: string; kind: string; label: string; recordId: string }>;
    edges: Array<{ id: string; source: string; target: string; kind: string }>;
  };
  assets: {
    domain: Array<Record<string, unknown>>;
    reverseOutline: Array<{ id: string; type: string; title: string; summary: string }>;
    volumes: Array<{ id: string; number: number; title: string; summary: string; chapterStart: number; chapterEnd: number }>;
    complete: {
      opening: Record<string, unknown>;
      worldview: Record<string, unknown>;
      style: Record<string, unknown>;
      foreshadows: Array<Record<string, unknown>>;
    };
    sourceSeed: Record<string, unknown>;
  };
}

async function main(): Promise<void> {
  // ── 1. 从库里取产物 ──
  const skillRows = await pg.query<{ slug: string; title: string; author: string | null; tags: string[]; content: string }>(
    `SELECT a.slug, a.title, a.author, a.tags, c.content
       FROM asset a JOIN asset_content c ON c.asset_id = a.id AND c.path = 'novel-skill.json'
      WHERE a.type = 'skill' ORDER BY a.slug`,
  );
  const bookRows = await pg.query<{ slug: string; title: string; author: string | null; tags: string[]; id: string }>(
    `SELECT slug, title, author, tags, id FROM asset WHERE type = 'book' AND visibility = 'public'`,
  );
  const bookBySlug = new Map(bookRows.rows.map((b) => [b.slug, b]));

  const session = driver.session();
  try {
    for (const row of skillRows.rows) {
      let doc: SkillDoc;
      try { doc = JSON.parse(row.content) as SkillDoc; } catch (e) {
        console.log(`${row.slug}: JSON 解析失败，跳过（${e instanceof Error ? e.message : e}）`);
        continue;
      }
      const rawId = doc.sourceBookId ?? "";
      // 产物里记的是目录名（连字符），模板书 slug 是下划线——两种都试
      const book = bookBySlug.get(rawId) ?? bookBySlug.get(rawId.replace(/-/g, "_"));
      const slug = book?.slug ?? rawId;
      if (!book) {
        console.log(`${row.slug}（sourceBookId=${rawId || "空"}）：库里没有同名模板书，跳过`);
        continue;
      }
      if (slugArg && slug !== slugArg) continue;
      const g = doc.graph ?? { nodes: [], edges: [] };
      const assets = doc.assets ?? { domain: [], reverseOutline: [], volumes: [], complete: undefined, sourceSeed: {} } as never;
      console.log(`《${book.title}》(${slug})：图 ${g.nodes.length} 节点 / ${g.edges.length} 边，域资产 ${assets.domain.length}`);

      // ── 2. 清掉同 graph_id 旧图（幂等）──
      await session.executeWrite((tx) => tx.run(
        `MATCH (n {graph_id: $gid}) DETACH DELETE n`, { gid: slug },
      ));

      // ── 3. Graph 主节点：开篇定调页的数据全在这 ──
      const opening = (assets.complete?.opening ?? {}) as Record<string, unknown>;
      const world = (assets.complete?.worldview ?? {}) as Record<string, unknown>;
      const style = (assets.complete?.style ?? {}) as Record<string, unknown>;
      const seed = (assets.sourceSeed ?? {}) as Record<string, unknown>;
      const s = (v: unknown): string => (typeof v === "string" ? v : "");
      const rules = Array.isArray(world.hardRules) ? (world.hardRules as string[]).join("\n") : "";
      const protagonistEdge = g.edges.find((e) => e.kind === "protagonist");
      const labelOf = (id: string | undefined): string =>
        g.nodes.find((n) => n.id === id)?.label ?? "";
      const antagonistEdge = g.edges.find((e) => e.kind === "rival");
      await session.executeWrite((tx) => tx.run(
        `MERGE (g:Graph {graph_id: $gid})
         SET g.title = $title,
             g.genre = 'infinite',
             g.sub_genre = $subGenre,
             g.era = $era,
             g.power_system = $powerSystem,
             g.worldview_seed = $worldviewSeed,
             g.book_rules = $bookRules,
             g.world_settings = $worldSettings,
             g.core_conflict = $coreConflict,
             g.protagonist = $protagonist,
             g.antagonist = $antagonist,
             g.protagonist_debut = $debut,
             g.gold_finger = $goldFinger,
             g.first_hook = $firstHook,
             g.style = $style`,
        {
          gid: slug,
          title: book.title,
          subGenre: s(opening.premise).slice(0, 120),
          era: s(world.era),
          powerSystem: s(world.powerSystem),
          worldviewSeed: s(world.setting),
          bookRules: rules,
          worldSettings: s(world.socialOrder),
          coreConflict: s(seed.centralConflict) || s(opening.centralMystery),
          protagonist: labelOf(protagonistEdge?.target),
          antagonist: labelOf(antagonistEdge?.target),
          debut: s(opening.protagonistInitialState),
          goldFinger: s(world.powerSystem),
          firstHook: JSON.stringify({ type: "环境突变", chapter: 1, text: s(opening.openingHook) }),
          style: JSON.stringify({
            perspective: s(style.perspective), proseRhythm: s(style.proseRhythm),
            narrativeDistance: s(style.narrativeDistance),
            dialoguePattern: s(style.dialoguePattern), suspensePattern: s(style.suspensePattern),
          }),
        },
      ));

      // ── 4. 域资产 → Entity ──
      const relSummary = new Map<string, string>();
      for (const a of assets.domain) {
        const type = String(a.type ?? "");
        if (type === "relation") {
          relSummary.set(String(a.id ?? ""), s(a.summary));
          continue;
        }
        const neoType = TYPE_MAP[type];
        if (!neoType) continue;
        await session.executeWrite((tx) => tx.run(
          `MERGE (e:Entity {graph_id: $gid, name: $name})
           SET e.type = $type, e.summary = $summary
           MERGE (g:Graph {graph_id: $gid})
           MERGE (g)-[:HAS_ENTITY]->(e)`,
          { gid: slug, name: s(a.name), type: neoType, summary: s(a.summary) },
        ));
      }

      // ── 5. 实体关系边（ally/rival/mentor/romance/sibling）──
      for (const e of g.edges) {
        const rel = REL_MAP[e.kind];
        if (!rel) continue;
        const a = g.nodes.find((n) => n.id === e.source);
        const b = g.nodes.find((n) => n.id === e.target);
        if (!a || !b) continue;
        await session.executeWrite((tx) => tx.run(
          `MATCH (a:Entity {graph_id: $gid, name: $a}), (b:Entity {graph_id: $gid, name: $b})
           MERGE (a)-[r:${rel}]->(b)
           SET r.summary = $summary`,
          {
            gid: slug, a: a.label, b: b.label,
            summary: relSummary.get(e.id.replace(/^relation:/, "")) ?? "",
          },
        ));
      }

      // ── 6. 逆向大纲 / 卷与循环 / 伏笔 ──
      for (const o of assets.reverseOutline ?? []) {
        await session.executeWrite((tx) => tx.run(
          `MERGE (o:Outline {graph_id: $gid, kind: $kind})
           SET o.title = $title, o.summary = $summary
           MERGE (g:Graph {graph_id: $gid})
           MERGE (g)-[:HAS_OUTLINE]->(o)`,
          { gid: slug, kind: s(o.type), title: s(o.title), summary: s(o.summary) },
        ));
      }
      for (const v of assets.volumes ?? []) {
        await session.executeWrite((tx) => tx.run(
          `MERGE (c:Cycle {graph_id: $gid, title: $title})
           SET c.summary = $summary, c.chapter_start = $start, c.chapter_end = $end, c.position = $pos
           MERGE (g:Graph {graph_id: $gid})
           MERGE (g)-[:HAS_CYCLE]->(c)`,
          { gid: slug, title: s(v.title), summary: s(v.summary), start: v.chapterStart ?? null, end: v.chapterEnd ?? null, pos: v.number ?? null },
        ));
      }
      for (const f of assets.complete?.foreshadows ?? []) {
        await session.executeWrite((tx) => tx.run(
          `MERGE (f:Foreshadow {graph_id: $gid, title: $title})
           SET f.setup = $setup, f.payoff = $payoff, f.status = $status,
               f.chapter_start = $start, f.chapter_end = $end
           MERGE (g:Graph {graph_id: $gid})
           MERGE (g)-[:HAS_FORESHADOW]->(f)`,
          {
            gid: slug, title: s(f.title), setup: s(f.setup), payoff: s(f.payoff),
            status: s(f.status), start: f.chapterStart ?? null, end: f.chapterEnd ?? null,
          },
        ));
      }

      // ── 7. book_catalog 不插行 ──
      // ready 有硬约束（graph_id/source_blob_key/asset_id/agent_count 四样俱全），
      // 这本的老母本正文已随旧开发机丢失，插行只能造假，违背约束本意。
      // 「已拆」角标走的是 skill 产物扫描，不依赖这行；「使用」接口的兜底见
      // server.ts /tianwang/books/:slug/use 的 skill 回退分支。
      console.log(`  ✓ 图谱已导入（未登记 book_catalog：母本正文缺失，ready 约束不满足）`);
    }
  } finally {
    await session.close();
    await driver.close();
    await pg.end();
  }
}

main().then(
  () => process.exit(0),
  (e) => { console.error(e); process.exit(1); },
);
