/**
 * 统一设定注册器 —— 新增接入点。
 *
 * 所有设定资产(内置分类模板/14 大域种族/45 流派文件设定/已拆书产物)
 * 经此统一入库为图谱 Setting / AgentTemplate 节点(方案 A+B 单一事实源)。
 * 后续新增来源(新流派/新拆书/新分类)同样调用这些注册函数即可——
 * MERGE 幂等,重复调用原地更新。调用时机:引擎创建后 + 世界观确认跑流水线前。
 */
import { readFile, readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { query, queryStrict } from "@skoob/core/db";
import { AGENT_TEMPLATES, type AgentTemplateDef } from "./agent-templates.js";
import { ASSET_TYPE_TO_DOMAIN, AGENT_TEMPLATE_TO_DOMAIN, RACE_DOMAINS, entityTypeToDomain } from "./setting-domains.js";
import { TIANWANG_AUTHORS } from "@skoob/tianwang";
import type { GraphBuilderService } from "./graph-builder.js";

/** 内置模板的人类可读说明(天王「智能体模板」Tab 详情页 Markdown 渲染)。 */
function builtinTemplateDescription(def: AgentTemplateDef): string {
  const mode = def.derive === "derive"
    ? `生成方式:先按「${def.deriveNaming || "派生实例"}」派生出 ${def.deriveCount} 个具象实例,再逐个生成档案(名词性实体不直接拟人化)。`
    : "生成方式:一对一直接生成(实体本身即智能体)。";
  const lines = [
    `# ${def.label}`,
    "",
    `用途:仿真推演中把「${def.label}」类实体生成成可发帖/回帖的智能体档案(第一人称自述、立场、欲望、能力与边界)。`,
    "",
    `命中关键词(实体名/类型包含其一即归入本类):${def.keywords.join("、")}`,
    "",
    mode,
    "",
    `产出字段:persona(自述) / bio / profession / abilities / limits / personality / backstory / relationships(关键关系)。`,
  ];
  return lines.join("\n");
}

/** 内置 9 分类模板 → AgentTemplate 节点(查询/派生锚定统一底层的模板源)。 */
export async function registerBuiltinTemplates(graphBuilder: GraphBuilderService): Promise<void> {
  const defs = Object.values(AGENT_TEMPLATES);
  // 默认公开模板也必须登记到统一权限目录；不覆盖管理员已有的上下架或权益设置。
  for (const def of defs) {
    await queryStrict(
      `INSERT INTO asset(type,slug,title,summary,visibility,review_status,source)
       VALUES ('agent',$1,$2,$3,'public','approved','builtin')
       ON CONFLICT (type,slug) WHERE creator_user_id IS NULL DO NOTHING`,
      [def.id, def.label, `创建${def.label}类角色，补全背景、立场、能力和关键关系。`],
    );
  }
  await Promise.all(defs.map((def) => graphBuilder.registerAgentTemplate({
    id: def.id,
    domain: AGENT_TEMPLATE_TO_DOMAIN[def.id] ?? "concept",
    name: def.id,
    zhName: def.label,
    // 派生型(职业/物品/能力/概念/势力)是类别——先派生实例再生成;其余是实体。
    form: def.derive === "derive" ? "category" : "entity",
    keywords: [...def.keywords],
    derive: def.derive,
    deriveCount: def.deriveCount,
    deriveNaming: def.deriveNaming,
    // 人类可读说明(生成提示词体量大、仍在代码里;图谱 content 存用途说明,
    // 天王「智能体模板」Tab 详情页直接渲染)。
    content: builtinTemplateDescription(def),
    source: "builtin",
  })));
}

/** 14 大域种族 → Setting(race 域;画像生成种族候选的唯一事实源)。 */
export async function registerRaceDomains(graphBuilder: GraphBuilderService): Promise<void> {
  await Promise.all(RACE_DOMAINS.flatMap((group) => [
    graphBuilder.registerSetting({
      domain: "race",
      name: group.label,
      content: `种族大域(14 域框架,可扩展):${group.races.join("、")}`,
      form: "category",
      source: "manual",
    }),
    ...group.races.map((race) => graphBuilder.registerSetting({
      domain: "race",
      name: race,
      zhLabel: race,
      content: `${race}:属于${group.label}(${group.domain})——14 域种族框架之一,仿真画像生成时作为种族候选匹配。`,
      form: "category",
      source: "manual",
    })),
  ]));
}

/** 流派文件「世界基础设定」分节 → Setting 节点(挂 BELONGS_TO 流派关联)。 */
export async function registerGenreSettings(
  graphBuilder: GraphBuilderService,
  genresDir: string,
): Promise<void> {
  let files: string[] = [];
  try {
    files = await readdir(genresDir);
  } catch {
    return;
  }
  const mdFiles = files.filter((f) => f.endsWith(".md"));
  await Promise.all(mdFiles.map(async (file) => {
    const genreId = file.replace(/\.md$/, "");
    const content = await readFile(join(genresDir, file), "utf-8").catch(() => "");
    const section = content.split("## 世界基础设定")[1] ?? "";
    if (!section) return;
    // 分节 → 统一设定域:力量体系→force、武器法宝→artifact、功法术法→skill、
    // 血脉体质→race、组织称谓→faction、人文环境→concept、变体扩展→genre、
    // 智能体派生提示→concept(派生规则,form=rule)。
    const subsections: ReadonlyArray<readonly [string, string, string]> = [
      ["力量体系", "force", "entity"],
      ["武器与法宝", "artifact", "category"],
      ["功法与术法", "skill", "category"],
      ["血脉与体质", "race", "category"],
      ["组织与称谓", "faction", "category"],
      ["人文环境", "concept", "entity"],
      ["变体与扩展", "genre", "category"],
      ["智能体派生提示", "concept", "rule"],
    ];
    await Promise.all(subsections.map(async ([heading, domain, form]) => {
      const body = section.split(`### ${heading}`)[1]?.split(/\n### /)[0] ?? "";
      const text = body.trim();
      if (!text) return;
      await graphBuilder.registerSetting({
        domain,
        name: `${genreId}:${heading}`,
        content: text.slice(0, 4000),
        form: form as "entity" | "category" | "rule",
        source: "genre",
        genre: genreId,
      });
    }));
  }));
}

/**
 * 已拆书产物（novel-skill.json 的 domainAssets）→ Setting 节点。
 *
 * 产物在库里（asset_content），不在 `.skoob/skills` 目录——那个目录已经没了，
 * 按目录扫的结果永远是空，而 catch 会把它变成「没有拆书产物」静静返回。
 *
 * projectRoot 保留在签名里：调用方普遍还在传，这一层不再用它。
 */
export async function registerDeconstructionAssets(
  graphBuilder: GraphBuilderService,
  _projectRoot: string,
): Promise<void> {
  const rows = await query<{ slug: string; content: string }>(
    `SELECT a.slug, c.content FROM asset a
       JOIN asset_content c ON c.asset_id = a.id AND c.path = 'novel-skill.json'
      WHERE a.type = 'skill' AND a.slug LIKE 'novel-source-%'`,
    [],
  ).catch(() => []);

  await Promise.all(rows.map(async ({ slug: skillId, content: raw }) => {
    try {
      const skill = JSON.parse(raw) as {
        deconstruction?: { source?: { title?: string; sourceBookId?: string }; domainAssets?: Array<{ id?: string; name?: string; type?: string; summary?: string }> };
      };
      const dc = skill.deconstruction;
      if (!dc?.domainAssets) return;
      // 拆书模板 → 母本关联:sourceBookId(slug) 匹配作者库 SourceBook 节点,
      // 建 DECONSTRUCTED_FROM 边——「作者→书→拆书模板」链路成图,二创/续写直接查。
      if (dc.source?.sourceBookId) {
        await graphBuilder.linkNovelTemplate({
          skillId,
          sourceBookSlug: dc.source.sourceBookId,
        });
      }
      await Promise.all(dc.domainAssets.map(async (asset) => {
        if (!asset.name) return;
        const type = asset.type ?? "";
        const domain = ASSET_TYPE_TO_DOMAIN[type];
        if (!domain) {
          // 模板没有的资产类型:按统一 schema 新增分类(AgentTemplate + Setting)。
          // 字段结构固定(domain/name/content/form/source),分类可扩展——
          // 查询侧 profile-generator 经图谱命中该新分类,用其派生规则生成。
          await graphBuilder.registerAgentTemplate({
            id: `asset-${type}`,
            domain: entityTypeToDomain(type),
            name: type,
            zhName: type,
            form: "category",
            keywords: [type],
            content: `拆书新增资产类型「${type}」:${asset.summary ?? ""}`.slice(0, 500),
            source: "deconstruction",
          });
        }
        await graphBuilder.registerSetting({
          domain: domain ?? entityTypeToDomain(type),
          name: asset.name,
          content: asset.summary ?? "",
          // 拆书资产是类别(角色/势力是实体,但作为母本资产按类别注册,派生时实例化)。
          form: "category",
          source: "deconstruction",
        });
      }));
    } catch {
      // 产物损坏跳过——不影响注册其余来源。
    }
  }));
}

/** 作者库入库(tianwang-authors.ts——天王模板作者+作品目录)。 */
export async function registerAuthorCatalog(graphBuilder: GraphBuilderService): Promise<void> {
  await Promise.all(TIANWANG_AUTHORS.map((author) => graphBuilder.registerAuthorBook({
    name: author.name,
    slug: author.slug,
    category: author.category,
    label: author.label,
    shortBio: author.short_bio,
    books: author.books.map((b) => ({
      title: b.title,
      slug: b.slug,
      year: b.year,
      category: b.category,
      tags: [...b.tags],
      shortDesc: b.short_desc,
    })),
  })));
}

/** 统一入口:一次注册全部来源(幂等,可反复调用)。 */
export async function registerSettingsLibrary(
  graphBuilder: GraphBuilderService,
  projectRoot: string,
  genresDir: string,
): Promise<void> {
  await Promise.all([
    registerBuiltinTemplates(graphBuilder),
    registerRaceDomains(graphBuilder),
    registerGenreSettings(graphBuilder, genresDir),
    registerDeconstructionAssets(graphBuilder, projectRoot),
    // 设定库模板约束:只注册实质设定(流派分节/种族/拆书资产/智能体分类模板)。
    // 代码枚举清单(审校维度/章尾钩子/能力表/事件类型/平台/剧情方向/舆情角色/
    // 种子类型/仿真轮次/智能体分类)是代码常量——代码本身就是真相源,不再镜像
    // 入设定库("标签式"单行内容不符合设定模板,会污染知识库检索)。
    // (本体类型目录 entity-type/relation-type 与拆书资产类型 asset-type 同理。)
    registerAuthorCatalog(graphBuilder),
  ]);
}
