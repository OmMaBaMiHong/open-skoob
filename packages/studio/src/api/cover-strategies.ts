import { z } from "zod";
import { queryStrict, requirePool } from "@skoob/core/db";

const Id = z.string().trim().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/);
export const CoverTypographySchema = z.object({
  template: z.enum(["classic", "modern", "suspense", "scifi"]),
  font: z.enum(["serif", "sans"]), color: z.string().regex(/^#[0-9a-f]{6}$/i),
  position: z.enum(["top", "bottom"]),
}).strict();
export const CoverStyleSchema = z.object({
  id: Id, name: z.string().trim().min(1).max(100),
  genres: z.array(z.string().trim().min(1).max(100)).max(50),
  priority: z.number().int().min(0).max(10000), enabled: z.boolean(),
  artStyle: z.string().trim().min(1).max(4000), composition: z.string().max(4000),
  palette: z.string().max(2000), negativePrompt: z.string().max(4000),
  typography: CoverTypographySchema,
  sampleUrl: z.string().max(2000).refine(value => !value || /^https?:\/\//i.test(value) || /^\/(?!\/)/.test(value), "样图地址必须为 HTTP(S) 或站内路径").optional(),
}).strict();
const ModelRef = z.object({ service: z.string().trim().max(200), model: z.string().trim().max(300) }).strict();
export const CoverConfigSchema = z.object({
  version: z.number().int().min(0), defaultStyleId: Id, autoEnabled: z.boolean(),
  platformOwnerId: z.string().trim().max(100), platformImage: ModelRef, platformText: ModelRef,
  styles: z.array(CoverStyleSchema).min(1).max(100),
}).strict().superRefine((config, ctx) => {
  if (new Set(config.styles.map(s => s.id)).size !== config.styles.length) ctx.addIssue({ code: "custom", message: "风格 ID 不能重复", path: ["styles"] });
  if (!config.styles.some(s => s.id === config.defaultStyleId)) ctx.addIssue({ code: "custom", message: "默认风格不存在", path: ["defaultStyleId"] });
  if (config.autoEnabled && (!config.platformOwnerId || !config.platformImage.service || !config.platformImage.model || !config.platformText.service || !config.platformText.model)) ctx.addIssue({ code: "custom", message: "启用自动配图前请配置平台身份及文字、生图模型" });
});
export type CoverStyle = z.infer<typeof CoverStyleSchema>;
export type CoverConfig = z.infer<typeof CoverConfigSchema>;
export const COVER_CONFIG_KEY = "tiangong.cover.settings";

/** Runtime reads never seed or repair configuration implicitly. */
export async function loadCoverConfig(): Promise<CoverConfig | null> {
  const rows = await queryStrict<{ value: string }>("SELECT value FROM platform_config WHERE key=$1", [COVER_CONFIG_KEY]);
  return rows[0] ? CoverConfigSchema.parse(JSON.parse(rows[0].value)) : null;
}

/** One transaction publishes the full snapshot and immutable asset versions. */
export async function saveCoverConfig(input: CoverConfig, expectedVersion: number): Promise<CoverConfig> {
  const validated = CoverConfigSchema.parse(input);
  if (!Number.isInteger(expectedVersion) || expectedVersion < 0) throw new Error("配置版本无效");
  const client = await requirePool().connect();
  try {
    await client.query("BEGIN");
    // Serialize first initialization too, before the settings row exists.
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [COVER_CONFIG_KEY]);
    const old = await client.query<{ value: string }>("SELECT value FROM platform_config WHERE key=$1 FOR UPDATE", [COVER_CONFIG_KEY]);
    const current = old.rows[0] ? CoverConfigSchema.parse(JSON.parse(old.rows[0].value)) : null;
    if ((current?.version ?? 0) !== expectedVersion) throw new Error("封面配置版本冲突，请刷新后再保存");
    const config = { ...validated, version: expectedVersion + 1 };
    if (!current) {
      const legacy = await client.query("SELECT a.id::text, a.slug, a.title, c.content FROM asset a JOIN asset_content c ON c.asset_id=a.id AND c.path='strategy.json' WHERE a.type='strategy' AND a.subtype='brainstorm'");
      const quality = await client.query("SELECT key,value FROM platform_config WHERE key LIKE 'tianmo.%' OR key='brainstorm.illustration_quality'");
      await client.query("INSERT INTO platform_config(key,value) VALUES($1,$2) ON CONFLICT(key) DO NOTHING", ["tiangong.cover.legacy-snapshot", JSON.stringify({ strategies: legacy.rows, settings: quality.rows })]);
    }
    for (const style of config.styles) {
      const asset = await client.query<{ id: string }>("INSERT INTO asset(type,subtype,slug,title,source,visibility,review_status,version) VALUES('strategy','cover',$1,$2,'platform','private','approved',$3) RETURNING id::text", [`tiangong-cover-v${config.version}-${style.id}`, style.name, config.version]);
      await client.query("INSERT INTO asset_content(asset_id,path,content) VALUES($1,'strategy.json',$2)", [asset.rows[0]!.id, JSON.stringify({ ...style, configVersion: config.version })]);
    }
    await client.query("INSERT INTO platform_config(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=now()", [COVER_CONFIG_KEY, JSON.stringify(config)]);
    await client.query("COMMIT");
    return config;
  } catch (error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
}

const aliases: Record<string, string> = {
  xuanhuan: "玄幻", xianxia: "仙侠", fantasy: "奇幻", "fantasy-east": "东方奇幻",
  history: "历史", "history-ark": "历史架空", "period-spy": "年代谍战",
  scifi: "科幻", "sci-fi": "科幻", "scifi-frontier": "科技末世",
  suspense: "悬疑", "urban-suspense": "都市悬疑", romance: "言情", "urban-emotion": "都市情感",
};
const tokens = (genre: string) => genre.split(/[,，、/|;；·+\s]+/u).filter(Boolean).map(value => {
  const key = value.normalize("NFKC").trim().toLowerCase();
  return aliases[key] ?? key;
});

export function resolveCoverStyle(config: CoverConfig, input: { genre: string; styleId?: string; boundStyleId?: string }): { style: CoverStyle; reason: string } {
  const chosen = input.styleId || input.boundStyleId;
  if (chosen) {
    const style = config.styles.find(s => s.id === chosen && s.enabled);
    if (!style) throw new Error(`所选封面风格 ${chosen} 不存在或已停用，请重新选择`);
    return { style, reason: input.styleId ? "用户指定风格" : "来源策略绑定风格" };
  }
  const actual = new Set(tokens(input.genre));
  const hits = config.styles.filter(s => s.enabled).map(style => ({ style,
    score: Math.max(0, ...style.genres.map(rule => {
      const required = tokens(rule);
      return required.length && required.every(tag => actual.has(tag)) ? required.length : 0;
    })),
  })).filter(hit => hit.score > 0).sort((a, b) => b.style.priority - a.style.priority || b.score - a.score || (a.style.id < b.style.id ? -1 : a.style.id > b.style.id ? 1 : 0));
  if (hits[0]) return { style: hits[0].style, reason: `题材匹配：${input.genre}${hits.length > 1 ? `；${hits.length} 条规则命中，按优先级、标签数及 ID 选择` : ""}` };
  const style = config.styles.find(s => s.id === config.defaultStyleId && s.enabled);
  if (!style) throw new Error("题材未命中且默认封面风格已停用，请选择已启用风格");
  return { style, reason: `使用默认风格：题材 ${input.genre || "未提供"} 未命中规则` };
}

export function publicCoverStyles(config: CoverConfig) {
  return config.styles.filter(s => s.enabled).map(({ id, name, genres, priority, sampleUrl, typography }) => ({ id, name, genres, priority, sampleUrl, typography }));
}

export function defaultCoverConfig(ownerId: string): CoverConfig {
  const rows: Array<[string, string, string[], string, string, string, CoverStyle["typography"]["template"]]> = [
    ["fantasy-east", "东方幻想插画", ["东方奇幻", "都市东方奇幻", "民俗异闻", "玄幻", "仙侠", "玄幻仙侠", "奇幻"], "东方幻想插画，水墨晕染与细腻笔触，不强制写实人物", "山水云气层层展开，法器或非凡环境形成单一视觉焦点", "黛青、云白与少量朱砂", "classic"],
    ["history-ark", "古风工笔", ["历史", "历史架空", "架空历史", "庙堂权谋"], "古风工笔画，精细线描与绢本设色", "宫阙纵深、服饰器物考究，以一个关键动作表达博弈", "朱砂、黛青、绢白", "classic"],
    ["period-spy", "复古胶片", ["年代谍战", "谍战", "年代"], "复古胶片摄影，克制颗粒与真实年代质感", "旧建筑与关键道具暗示潜伏关系，保留负空间", "暖褐、青灰与暗绿", "modern"],
    ["urban-suspense", "冷峻悬疑海报", ["都市悬疑", "悬疑"], "冷峻悬疑海报，克制写实或符号构图", "突出关键线索和负空间，不强制出现人物", "冷灰蓝与少量警示红", "suspense"],
    ["scifi-frontier", "科幻概念艺术", ["科幻", "科技末世", "科幻末世", "赛博朋克", "末世"], "科幻概念艺术，工业结构与空间尺度清晰", "按故事选择深空、科技城市或失控设施，突出主体尺度", "深蓝、金属灰与少量警示色", "scifi"],
    ["urban-emotion", "生活叙事插画", ["都市情感", "言情", "情感"], "生活叙事插画，柔和手绘笔触", "人物关系融入生活空间，用窗光与动作传达情绪", "柔和暖色、自然绿色与米白", "modern"],
  ];
  return { version: 0, autoEnabled: false, platformOwnerId: ownerId, platformImage: { service: "", model: "" }, platformText: { service: "", model: "" }, defaultStyleId: "fantasy-east",
    styles: rows.map(([id, name, genres, artStyle, composition, palette, template]) => ({ id, name, genres, priority: 100, enabled: true, artStyle, composition, palette, negativePrompt: "水印、乱码文字、拼贴、畸形肢体、模糊主体", typography: { template, font: template === "classic" ? "serif" : "sans", color: template === "classic" ? "#f5eedc" : "#ffffff", position: "top" } })) };
}
