/** Stable built-in style references. Importing this module does not write the database. */
import { CreativeStyleDefinitionSchema, type CreativeStyleDefinition } from "./creative-styles.js";

export const CREATIVE_STYLE_SEED_SOURCE = "skoob-creative-style-reference-20261025";
export interface CreativeStyleSeedEntry { slug: string; style: CreativeStyleDefinition }
export interface CreativeStyleSeedPorts {
  find(slug: string, ownerId: null): Promise<{ assetId: string; version: number; title: string } | null>;
  save(input: { ownerId: null; source: "builtin"; visibility: "public"; reviewStatus: "approved"; slug: string; style: CreativeStyleDefinition; changelog: string }): Promise<{ assetId: string; version: number; title: string }>;
}

export const AUTHORED_TEXT_STYLE_ENTRIES: readonly CreativeStyleSeedEntry[] = [
  {
    slug: "skoob-style-clear-natural-text-v1",
    style: CreativeStyleDefinitionSchema.parse({
      title: "清晰自然表达", summary: "通用文本表达规则，可用于小说及其他文字任务。Skoob 内置示例。",
      creationDomains: ["general"], outputModalities: ["text"], styleDimensions: ["writing"],
      themeIds: [], visualFamilies: [], applicationScenes: ["creation_assist"], tags: [CREATIVE_STYLE_SEED_SOURCE, "Skoob原创", "通用文本"],
      consumption: { text: { guidance: "围绕用户当前任务使用清晰、具体、自然的表达。保持既有事实、人物身份、选定范围与用户草稿；用动作和细节传达必要信息，不把未经发生的事件当作事实，不因文风选择擅自改变剧情或执行媒体生成。根据用户选定的内容形态调整对白、叙述和说明的比例。" } },
      presentation: { samples: [], media: [] }, genreRefs: [],
      provenance: { label: "Skoob 内置原创文字风格", notes: "用于验证通用创作域与明确 text 输出的组合；无封面或视频不影响文本适用性。" },
    }),
  },
  {
    slug: "skoob-style-novel-scene-viewpoint-v1",
    style: CreativeStyleDefinitionSchema.parse({
      title: "小说 · 场景与人物视角", summary: "保持人物视角与知情范围，围绕场景、动作和因果组织小说正文。Skoob 内置示例。",
      creationDomains: ["novel"], outputModalities: ["text"], styleDimensions: ["narrative", "writing"],
      themeIds: [], visualFamilies: [], applicationScenes: ["creation_assist"], tags: [CREATIVE_STYLE_SEED_SOURCE, "Skoob原创", "小说文本"],
      consumption: { text: { guidance: "按作者选定的小说章节、人物与写作目标组织当前场景。保持叙述视角、人物已知事实和前后因果，让情绪通过可观察的动作、对白和环境细节呈现；保留原有设定与已确认内容。风格适用于小说正文，不将画面渲染参数、镜头转场口令或视频时长混入正文。" } },
      presentation: { samples: [], media: [] }, genreRefs: [],
      provenance: { label: "Skoob 内置原创文字风格", notes: "明确 novel 与 text 适用性；不覆盖或复制既有天王流派。" },
    }),
  },
];

export async function loadCreativeStyleSeedEntries(): Promise<CreativeStyleSeedEntry[]> {
  return [...AUTHORED_TEXT_STYLE_ENTRIES];
}

/** Existing IDs and versions are reused; neither a UI seed nor a rerun creates production jobs. */
export async function seedCreativeStyles(ports: CreativeStyleSeedPorts, entries?: readonly CreativeStyleSeedEntry[]) {
  const source = entries ?? await loadCreativeStyleSeedEntries();
  const styles: Array<{ assetId: string; version: number; title: string; slug: string; reused: boolean }> = [];
  for (const entry of source) {
    const existing = await ports.find(entry.slug, null);
    const record = existing ?? await ports.save({ ownerId: null, source: "builtin", visibility: "public", reviewStatus: "approved", slug: entry.slug, style: entry.style, changelog: `${CREATIVE_STYLE_SEED_SOURCE}：Skoob 内置原创文字风格。` });
    styles.push({ assetId: record.assetId, version: record.version, title: record.title, slug: entry.slug, reused: existing !== null });
  }
  return { referenceCount: 0, authoredTextCount: AUTHORED_TEXT_STYLE_ENTRIES.length,
    created: styles.filter(style => !style.reused).length, reused: styles.filter(style => style.reused).length, styles,
    generatedMedia: 0, createdProjects: 0, externalWrites: 0 };
}