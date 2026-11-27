import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, stat, unlink, writeFile } from "@skoob/core";
import { dirname, join } from "node:path";
import { assertSafeBookId, type SimulationSeed } from "@skoob/core";

export interface TianmoSourceEvidence {
  readonly title: string;
  readonly sourceUrl: string;
}

export function buildTianmoStoryBrief(
  seed: SimulationSeed,
  evidence: ReadonlyArray<TianmoSourceEvidence>,
): string {
  const actors = seed.actors.map((actor) => [
    `- ${actor.role}`,
    `  - 公开目标：${actor.publicGoal}`,
    `  - 隐藏目标：${actor.hiddenGoal}`,
    `  - 资源：${actor.resources.join("、") || "无"}`,
    `  - 约束：${actor.constraints.join("、") || "无"}`,
  ].join("\n")).join("\n");
  const sources = evidence.length > 0
    ? evidence.map((item) => `- [${item.title}](${item.sourceUrl})`).join("\n")
    : seed.sourceEventIds.map((id) => `- ${id}`).join("\n");
  return [
    `# 天魔故事 Seed · ${seed.id}`,
    "",
    `题材：${seed.genre}`,
    `故事前提：${seed.premise}`,
    `导火索：${seed.incitingIncident}`,
    "",
    "## 角色驱动",
    actors,
    "",
    "## 故事场",
    `- 势力：${seed.factions.join("、")}`,
    `- 场景：${seed.locations.join("、")}`,
    `- 世界规则：${seed.rules.join("、")}`,
    `- 升级触发器：${seed.triggers.join("、")}`,
    "",
    "## 来源证据",
    sources,
  ].join("\n");
}

export async function applyTianmoSeedToBook(input: {
  readonly projectRoot: string;
  readonly bookId: string;
  readonly seed: SimulationSeed;
  readonly evidence: ReadonlyArray<TianmoSourceEvidence>;
}): Promise<{ readonly applied: boolean; readonly artifactPath: string; readonly focusPath: string }> {
  const bookId = assertSafeBookId(input.bookId, "bookId");
  const bookDir = join(input.projectRoot, "books", bookId);
  const bookStats = await stat(bookDir).catch(() => null);
  if (!bookStats?.isDirectory()) throw new Error(`Book ${bookId} not found.`);
  const storyDir = join(bookDir, "story");
  const artifactName = `${input.seed.id.replace(/[^\p{L}\p{N}._-]+/gu, "-")}.md`;
  const artifactPath = join(storyDir, "inspirations", artifactName);
  const focusPath = join(storyDir, "current_focus.md");
  const brief = buildTianmoStoryBrief(input.seed, input.evidence);
  const marker = `TIANMO-SEED ${input.seed.id}`;
  const current = await readFile(focusPath, "utf-8").catch(() => "# 当前聚焦\n");
  const relativeArtifactPath = `story/inspirations/${artifactName}`;

  await atomicWrite(artifactPath, `${brief}\n`);
  if (current.includes(`<!-- ${marker} START -->`)) {
    return { applied: false, artifactPath, focusPath };
  }
  const section = [
    `<!-- ${marker} START -->`,
    `## 天魔灵感 · ${input.seed.id}`,
    `完整灵感资产：${relativeArtifactPath}`,
    "",
    brief,
    `<!-- ${marker} END -->`,
  ].join("\n");
  await atomicWrite(focusPath, `${current.trimEnd()}\n\n${section}\n`);
  return { applied: true, artifactPath, focusPath };
}

async function atomicWrite(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, "utf-8");
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}
