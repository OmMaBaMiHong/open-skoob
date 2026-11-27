import { z } from "zod";
import yaml from "js-yaml";

export const GenreProfileSchema = z.object({
  name: z.string(),
  id: z.string(),
  language: z.enum(["zh", "en"]).default("zh"),
  chapterTypes: z.array(z.string()),
  fatigueWords: z.array(z.string()),
  numericalSystem: z.boolean().default(false),
  powerScaling: z.boolean().default(false),
  eraResearch: z.boolean().default(false),
  pacingRule: z.string().default(""),
  satisfactionTypes: z.array(z.string()).default([]),
  auditDimensions: z.array(z.number()).default([]),
  // P1-11:题材种子模板(对齐 MiroShark preset_templates)——建图种子/建议 agent/平台/轮次。
  seedDocument: z.string().default(""),
  estimatedAgents: z.number().default(30),
  suggestedPlatforms: z.array(z.string()).default([]),
  estimatedRounds: z.number().default(72),
  /**
   * 流派大类（fantasy/cultivation/urban/scifi/…）与一句话定位、徽章。
   *
   * 真实来源是正文里「Niubix 原始流派参数」yaml 块——frontmatter 里没有，
   * parseGenreProfile 会从 body 提取补进来。没有该块的流派留空，
   * 前端归入「未标大类」，不许用名字正则瞎猜。
   */
  category: z.string().optional(),
  badge: z.string().optional(),
  summary: z.string().optional(),
});

export type GenreProfile = z.infer<typeof GenreProfileSchema>;

export interface ParsedGenreProfile {
  readonly profile: GenreProfile;
  readonly body: string;
}

export function parseGenreProfile(raw: string): ParsedGenreProfile {
  const fmMatch = raw.match(/^---\s*\n([\s\S]*?)\n---\s*\n([\s\S]*)$/);
  if (!fmMatch) {
    throw new Error("Genre profile missing YAML frontmatter (--- ... ---)");
  }

  const frontmatter = yaml.load(fmMatch[1]) as Record<string, unknown>;
  const base = GenreProfileSchema.parse(frontmatter);
  const body = fmMatch[2].trim();

  /*
   * category/badge/summary 住在正文「Niubix 原始流派参数」的 ```yaml 块里，
   * 不在 frontmatter——45 个流派里 29 个有。提取失败就当没有，
   * 绝不从名字反推（前端正则分组那套脏数据就是这么来的）。
   */
  const niubix = extractNiubixParams(body);
  const profile: GenreProfile = {
    ...base,
    ...(typeof niubix.category === "string" && niubix.category ? { category: niubix.category } : {}),
    ...(typeof niubix.badge === "string" && niubix.badge ? { badge: niubix.badge } : {}),
    ...(typeof niubix.summary === "string" && niubix.summary ? { summary: niubix.summary } : {}),
  };

  return { profile, body };
}

/** 从正文提取 Niubix 原始参数 yaml 块（只取 category/badge/summary 三个标量）。 */
function extractNiubixParams(body: string): Record<string, unknown> {
  const match = body.match(/##\s*原始流派参数\s*\n+```ya?ml\s*\n([\s\S]*?)```/);
  if (!match) return {};
  try {
    const parsed = yaml.load(match[1]);
    return parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}
