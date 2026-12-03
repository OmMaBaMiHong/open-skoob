import { NovelSourceLocatorSchema, sourceRagCollections, TianwangSkillPublisher, UnifiedBookSkillSchema, renderUnifiedBookSkillFiles } from "@skoob/core";
import { queryStrict, readCapabilityFile, readCapabilityFilesBySlug, readLocatedObject, readNovelLocator } from "@skoob/core/db";
import { TianwangNovelIndexSchema } from "@skoob/tianwang";
import { ContributionSkillSchema, type ContributionBundle } from "./template-contribution-bundle.js";

type Reference = NonNullable<ContributionBundle["reference"]>;
const referencePath = "contribution-reference.json";
const prefix = "novel-source-contributed-";
export const CLOUD_MOTHER_LOCAL_PREFIX = "contributed-local-";

export async function readInstalledCloudMother(owner: string, slug: string): Promise<string | null> {
  const [row] = await queryStrict<{ local_skill_id: string }>(
    "SELECT local_skill_id FROM cloud_mother_install WHERE local_slug=$1 AND owner_user_id=$2", [slug, owner]);
  return row?.local_skill_id ?? null;
}

export async function exportContributionReference(slug: string, graphId: string, kind: "book" | "source", imported: boolean): Promise<Reference | undefined> {
  if (imported) {
    const skillId = await import("./novel-source-service.js").then(mod => mod.resolveNovelSourceSkillId(slug, graphId));
    const raw = skillId ? await readCapabilityFile(skillId, referencePath) : null;
    return raw ? (JSON.parse(raw) as { reference: Reference }).reference : undefined;
  }
  const locator = await readNovelLocator(kind, slug);
  if (!locator?.skill || locator.graphId !== graphId) return undefined;
  const [rawSkill, rawIndex] = await Promise.all([
    readCapabilityFile(locator.skill, "novel-skill.json"), readLocatedObject(locator.chapterIndex),
  ]);
  if (!rawSkill || !rawIndex) return undefined;
  const skill = ContributionSkillSchema.parse(JSON.parse(rawSkill));
  const index = TianwangNovelIndexSchema.parse(JSON.parse(rawIndex));
  if (skill.id !== locator.skill || skill.graphId !== graphId || skill.indexRevision !== locator.indexRevision
    || index.sourceRevision !== locator.indexRevision) return undefined;
  return { skill, chapters: index.chapters.map(chapter => chapter.chapterNumber) };
}

export async function publishContributionReference(input: { root: string; owner: string; slug: string; graphId: string; title: string; reference: Reference }) {
  const { reference, graphId, slug, title } = input;
  const skillId = `novel-source-${graphId}-${reference.skill.indexRevision.slice(0, 12)}`;
  const locator = {
    version: 1 as const, kind: "source" as const, id: skillId, graphId,
    indexRevision: reference.skill.indexRevision, rag: sourceRagCollections(graphId),
    chapterIndex: referencePath, chapterRoot: `skill:${skillId}/`, skill: skillId, referenceOnly: true as const,
  };
  const skill = UnifiedBookSkillSchema.parse({
    ...reference.skill,
    id: skillId, version: 3, sourceBookId: slug, graphId, locator: { kind: "source", id: skillId },
    name: `${title} Skill`, description: "已公开的小说拆书素材与章节卡",
    whenToUse: `用《${title}》的拆书成果做二创参考。`, source: "external",
    triggers: [], sessionKinds: [], promptPacks: [], contextNeeds: [],
    toolHints: ["query_novel_index", "read_novel_asset", "explore_novel_graph"],
    capabilities: reference.skill.capabilities.filter(capability => capability !== "read-evidence"),
    body: "使用本 Skill 时，按所选母本读取已有章节卡、卷与循环及人物设定，引用章号。该贡献包包含拆书资产，原书正文由其独立来源提供。",
  });
  const files = [
    ...renderUnifiedBookSkillFiles(skill),
    { name: referencePath, content: JSON.stringify({ locator, reference }) },
  ];
  const existing = await readCapabilityFilesBySlug(skillId);
  if (!files.every(file => existing.some(saved => saved.path === file.name && saved.content === file.content))) {
    const publisher = new TianwangSkillPublisher({ projectRoot: input.root, creatorUserId: input.owner, visibility: "private" });
    await publisher.publishFiles(skillId, files);
  }
  return skillId;
}

export async function readContributionLocator(id: string) {
  if (!id.startsWith(prefix)) return null;
  const raw = await readCapabilityFile(id, referencePath);
  if (!raw) return null;
  const { locator } = JSON.parse(raw);
  const parsed = NovelSourceLocatorSchema.parse(locator);
  return parsed.id === id && parsed.skill === id && parsed.referenceOnly === true ? parsed : null;
}
