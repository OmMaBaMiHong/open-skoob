/**
 * 二创里的母本角色：分身模型（docs/plans/2026-10-01-remix-and-realm-ladder-design.md 第一、三节）。
 *
 * 母本角色卡是「主身」，信息永远保留；每一本二创书在它下面长一个「分身」（新书名册里的一张卡，
 * parent 指回主身），在新书里各自成长。同一个主身可以被很多人、很多本书二创——就是很多条分支。
 *
 * - 同人 / 续作：建书时把母本主要角色直接分身进新书名册，继承整张卡和母本记忆；
 * - 魔改 / 融合：不自动复制。世界观、角色步骤拿到「母本角色原型」名册，按新设定改写时在卡上写
 *   `prototype: 原型名`，落卡时自动挂到原型下面成为分身；
 * - 无母本的纯原创不进入这条分支；fresh 仅用于读取历史关系。
 *
 * 分身卡的 `profile_extra.branch` 记录来源（主身、母本、模式、时间），前端与审计按它画分支。
 */
import { listAgents, listBookCast, setAgentParent, setAgentProfileExtraKey, getAgent, agentUid, type AgentRecord } from "@skoob/core/db";
import { readAgentMemoryDigest, readBookRealmLadders, writeBookRealmLadders } from "@skoob/core";
import { novelSkillService, readNovelSourceRealmLadders } from "./novel-source-service.js";
import { readBookSourceTemplates } from "./book-source-template.js";

export type RemixMode = "fanfic" | "sequel" | "remold" | "mixed" | "fresh";

const MODE_LABELS: Readonly<Record<RemixMode, string>> = { fanfic: "同人", sequel: "续作", remold: "魔改", mixed: "融合", fresh: "原创" };

/** 母本主要角色：剧情权重 ≥ 此值或 major 层级，最多取这么多个。 */
const SOURCE_CAST_MIN_WEIGHT = 50;
const SOURCE_CAST_LIMIT = 30;

export function remixModeOf(templateIds: readonly string[]): RemixMode | null {
  for (const id of templateIds) {
    const match = /^(fanfic|sequel|remold|mixed|fresh)-policy$/u.exec(id);
    if (match) return match[1] as RemixMode;
  }
  return null;
}

/** 同人、续作：原作角色直接分身进新书，带着原作的卡与记忆。 */
export function inheritsCast(mode: RemixMode | null): boolean {
  return mode === "fanfic" || mode === "sequel";
}

export interface SourceCast {
  readonly skillId: string;
  readonly graphId: string;
  readonly title: string;
  readonly agents: readonly AgentRecord[];
}

export interface AgentBranchInfo {
  readonly fromUid: string;
  readonly fromName: string;
  readonly fromBook: string;
  readonly fromTitle: string;
  readonly mode: RemixMode;
  readonly at: string;
}

/** 读所选母本的主要角色（名册优先，未绑定的按 origin 兜底）。 */
export async function readSourceCasts(templateIds: readonly string[]): Promise<SourceCast[]> {
  const out: SourceCast[] = [];
  for (const skillId of templateIds.filter((id) => id.startsWith("novel-source-"))) {
    try {
      const { skill, locator } = await novelSkillService().locate(skillId);
      const bound = await listBookCast(locator.graphId).catch(() => []);
      const all = bound.length > 0 ? bound : await listAgents({ origin: `book:${locator.graphId}`, kind: "character", limit: 500 }).catch(() => []);
      const agents = [...all]
        .filter((agent) => agent.kind === "character")
        .filter((agent) => agent.tier === "major" || agent.plotWeight >= SOURCE_CAST_MIN_WEIGHT)
        .sort((a, b) => b.plotWeight - a.plotWeight)
        .slice(0, SOURCE_CAST_LIMIT);
      out.push({ skillId, graphId: locator.graphId, title: skill.name.replace(/\s*Skill$/u, ""), agents });
    } catch (error) {
      console.warn(`[remix] 母本 ${skillId} 角色名册读取失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return out;
}

/**
 * 把一张新书卡挂到母本主身下面：parent 指回主身、记录分支来源；
 * 新卡还没有记忆时继承主身的记忆摘要（同人 / 续作带着原作经历进场）。
 */
export async function markBranch(childUid: string, parent: AgentRecord, info: Omit<AgentBranchInfo, "fromUid" | "fromName" | "at">): Promise<void> {
  await setAgentParent(childUid, parent.uid);
  const branch: AgentBranchInfo = { fromUid: parent.uid, fromName: parent.name, ...info, at: new Date().toISOString() };
  await setAgentProfileExtraKey(childUid, "branch", branch);
  const child = await getAgent(childUid);
  const parentDigest = readAgentMemoryDigest(parent.profileExtra);
  if (child && parentDigest && !readAgentMemoryDigest(child.profileExtra) && inheritsCast(info.mode)) {
    await setAgentProfileExtraKey(childUid, "memoryDigest", parentDigest);
  }
}

type UpsertAgents = (
  bookId: string,
  agents: ReadonlyArray<{ [key: string]: unknown; name: string }>,
  source: string,
) => Promise<void>;

/**
 * 同人 / 续作建书：母本主要角色分身进新书名册（走既有的落卡口，名册 + 绑定 + 图谱一致），
 * 再挂到主身下面。幂等：已经是同一主身分身的卡不重复处理。
 */
export async function branchSourceCastIntoBook(bookId: string, templateIds: readonly string[], upsertAgents: UpsertAgents): Promise<number> {
  const mode = remixModeOf(templateIds);
  if (!inheritsCast(mode)) return 0;
  let branched = 0;
  for (const cast of await readSourceCasts(templateIds)) {
    if (!cast.agents.length) continue;
    await upsertAgents(bookId, cast.agents.map((agent) => ({
      name: agent.name, type: agent.agentType, tier: agent.tier, plot_weight: agent.plotWeight,
      persona: agent.persona, bio: agent.bio, appearance: agent.appearance, goal: agent.goal,
      conflict: agent.conflict, abilities: agent.abilities, relationships: agent.relationships,
      growth: agent.growth, flow_tags: [...agent.flowTags],
      behavior: agent.behavior,
    })), `remix:${mode}:${cast.graphId}`);
    for (const parent of cast.agents) {
      const childUid = agentUid(`book:${bookId}`, parent.name);
      const child = await getAgent(childUid).catch(() => null);
      if (!child) continue;
      const existing = child.profileExtra?.branch as { fromUid?: string } | undefined;
      if (existing?.fromUid === parent.uid) continue;
      await markBranch(childUid, parent, { fromBook: cast.graphId, fromTitle: cast.title, mode: mode! });
      branched += 1;
    }
  }
  if (branched) console.log(`[remix] ${bookId} ${MODE_LABELS[mode!]}：${branched} 个母本角色分身进名册`);
  return branched;
}

const sourcesCache = new Map<string, { at: number; value: Promise<{ mode: RemixMode | null; casts: SourceCast[] }> }>();

/** 这本书的二创来源（模式 + 母本角色名册），短缓存：落卡时每张卡都会问。 */
export function bookRemixSources(bookId: string): Promise<{ mode: RemixMode | null; casts: SourceCast[] }> {
  const hit = sourcesCache.get(bookId);
  if (hit && Date.now() - hit.at < 60_000) return hit.value;
  const value = (async () => {
    const recorded = await readBookSourceTemplates(bookId).catch(() => []);
    if (!recorded.length) return { mode: null, casts: [] };
    const ids = [...recorded.map((row) => row.templateSlug), ...recorded.map((row) => row.mode).filter(Boolean)];
    return { mode: remixModeOf(ids), casts: await readSourceCasts(ids) };
  })();
  sourcesCache.set(bookId, { at: Date.now(), value });
  return value;
}

/**
 * 魔改 / 融合：模型改写原型时在卡上写了 prototype（「原型名」或「书名/原型名」），
 * 落卡时把这张新卡挂到原型主身下面，成为它在这本书里的分身。
 */
export async function linkPrototype(bookId: string, childUid: string, prototype: string): Promise<boolean> {
  const wanted = prototype.trim();
  if (!wanted) return false;
  const { mode, casts } = await bookRemixSources(bookId);
  if (!mode) return false;
  const [bookHint, nameHint] = wanted.includes("/") ? wanted.split("/", 2) as [string, string] : ["", wanted];
  for (const cast of casts) {
    if (bookHint && !cast.title.includes(bookHint)) continue;
    const parent = cast.agents.find((agent) => agent.name === nameHint.trim());
    if (!parent) continue;
    const child = await getAgent(childUid).catch(() => null);
    if ((child?.profileExtra?.branch as { fromUid?: string } | undefined)?.fromUid === parent.uid) return true;
    await markBranch(childUid, parent, { fromBook: cast.graphId, fromTitle: cast.title, mode });
    return true;
  }
  return false;
}

/** 世界观 / 角色 / 大纲步骤看到的母本角色名册，说法按模式不同。 */
export function renderSourceCast(casts: readonly SourceCast[], mode: RemixMode | null): string {
  const withAgents = casts.filter((cast) => cast.agents.length > 0);
  if (!withAgents.length || !mode) return "";
  const guide: Record<RemixMode, string> = {
    fanfic: "同人：这些原作角色已作为分身进入本书名册，保持原作的性格、关系与能力；新增的经历写在本书里即可。",
    sequel: "续作：这些原作角色已作为分身进入本书名册，从原作终局状态接着往下写，性格与关系延续原作。",
    remold: "魔改：以下是母本人物原型。默认保留母本世界、修炼与战斗体系，按已确认范围改写身份、能力与关系；改写自某个原型的角色，在该角色卡里写 prototype 字段为原型名。",
    mixed: "融合：以下来自多本母本的原型按需选用；改写自某个原型的角色，在该角色卡里写 prototype 字段为「书名/原型名」。",
    fresh: "原创：以下原型只作人物塑造参考，不要沿用名字与身份。",
  };
  const lines = [`### 母本角色（${MODE_LABELS[mode]}）`, guide[mode]];
  for (const cast of withAgents) {
    lines.push(`《${cast.title}》：`);
    for (const agent of cast.agents) {
      const persona = (agent.persona || agent.bio || "").replace(/\s+/gu, " ").slice(0, 80);
      const relation = agent.relationships.replace(/\s+/gu, " ").slice(0, 60);
      lines.push(`- ${agent.name}（${agent.agentType || agent.kind}，权重 ${agent.plotWeight}）${persona}${relation ? `｜关系：${relation}` : ""}`);
    }
  }
  return lines.join("\n");
}

/**
 * 同人 / 续作 / 魔改：母本的境界天梯作为基准继承进新书（书里还没有天梯时）。
 * 世界观步骤看得到母本天梯，模型给出自己的版本会覆盖；没给就保留继承的这份。
 */
export async function inheritSourceRealmLadder(bookId: string, templateIds: readonly string[]): Promise<boolean> {
  const mode = remixModeOf(templateIds);
  if (mode !== "fanfic" && mode !== "sequel" && mode !== "remold") return false;
  if (await readBookRealmLadders(bookId)) return false;
  for (const skillId of templateIds.filter((id) => id.startsWith("novel-source-"))) {
    const ladders = await readNovelSourceRealmLadders(skillId).catch(() => null);
    if (!ladders) continue;
    await writeBookRealmLadders(bookId, { ...ladders, source: "inherited", updatedAt: new Date().toISOString() });
    console.log(`[remix] ${bookId} 继承母本境界天梯：${ladders.ladders.map((ladder) => ladder.name).join("、")}`);
    return true;
  }
  return false;
}
