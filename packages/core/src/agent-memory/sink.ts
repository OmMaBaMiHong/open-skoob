/**
 * 仿真收口器：一场仿真结束 → 提炼 → 三路写入（沉淀层唯一入口）。
 *
 * 1. 本场提炼落成书文件 `story/agents/runs/<stage>-<runId>.md`：权威在文件，
 *    写入时自动登记成记忆来源（证据链的 source）。
 * 2. 记忆 v2：每个角色 `agent:<uid>:经历/关系/底账/手段` + 世界 `book:world:推演定论`，
 *    以本场文件为证据提案并**自动接受**（2026-10-01 拍板，见 docs/product-positioning.md 第六节）。
 *    写作侧 book-recall 已接这张库，沉淀下来的记忆会被正文/卷纲召回。
 * 3. 角色卡 `profile_extra.memoryDigest`：有界摘要，仿真 / 召唤 / 专家团 / 剧场进场时渲染。
 * 4. 进化（传了 evolve 口时）：够格的角色交给大模型——按记忆**改写**人设/简介/目标/冲突/能力/关系/成长，
 *    提炼「情境 → 惯用手段」技能；改写前后与技能落 `story/agents/evolution/*.md` 作证据，
 *    记忆 v2 记 `agent:<uid>:画像`（含上一版，可回滚）与 `agent:<uid>:手段`。
 *
 * 5. 个人智能体（用户化身，2026-10-01 起与书中角色同等待遇）：本书在场的化身同样收口——
 *    摘要写回账号下的 `user_assistant.profile_extra`（跨书累积）；进化走 `evolveAvatar` 口，
 *    结果存为 `evolvedProfile` 补充，**不改写用户手写的 persona/bio**。
 *
 * 任何一路失败只告警不抛：仿真已经跑完，沉淀可以补，不能反过来让创作步骤失败。
 * 同一本书的收口按提交顺序串行（连跑两场不会互相覆盖摘要）。
 */
import { createHash } from "node:crypto";
import type { AgentRecord } from "../db/agent-store.js";
import { listAgents, listBookCast, setAgentProfileExtraKey } from "../db/agent-store.js";
import { listBookParticipantAvatars, setUserAssistantProfileExtraKey, updateUserAssistantProfileExtra, type UserAvatar } from "../db/user-store.js";
import { AgentMemoryStore } from "@skoob/memory/storage/agent-memory-store";
import { UserMemory } from "./user-memory.js";
import { canonProfileFields, canonProfileKey } from "./canon-profile.js";
import { participantTheaterScope, publicTheaterTaskId, retainAgentExperience } from "./experience.js";
import { readOptionalMemory } from "@skoob/memory/optional-read";
import { digestSimulation, speechesFromActions, type SimulationDigestLlm } from "../creation-loop/simulation-digest.js";
import { putBookFile } from "../db/book-store.js";
import { queryStrict, requirePool } from "../db/pool.js";
import type { AgentRewriteResult } from "../agents/agent-sync.js";
import { absorbRun, updateDirectorHandbook } from "./director.js";
import {
  EVOLUTION_POLICY,
  EVOLUTION_LOG_LIMIT,
  renderDigestForEvolution,
  shouldEvolve,
  distillSimulationRun,
  mergeRunIntoDigest,
  readAgentMemoryDigest,
  runHasSubstance,
  stageLabel,
  CONTENT_ACTIONS,
  type AgentMemoryDigest,
  type SimulationRunDigest,
} from "./digest.js";

export interface RecordSimulationMemoryInput {
  readonly bookId: string;
  readonly runId: string;
  readonly stage: string;
  readonly chapter?: number;
  readonly trajectory: Readonly<Record<string, unknown>>;
  readonly llm: SimulationDigestLlm;
  /**
   * 正史写入策略（2026-12-01 双轨隔离裁决）：
   * - `"canon"`：创作流水线仿真，写入 `book/main` 记忆与角色卡摘要并允许人物进化；
   * - `"living-overlay"`：剧场闲聊/陪伴演绎默认策略，只沉淀到隔离的 `theater` 分支与用户侧经历，
   *   绝不覆写小说正史人物卡、导演手册或世界推演定论（仅当作者显式采纳入正史时才传 `"canon"`）。
   */
  readonly canonPolicy?: "canon" | "living-overlay";
  /** 进化口：传了就在沉淀后对够格的角色做大模型改写 + 技能提炼（同一书队列内串行）。 */
  readonly evolve?: EvolveAgentPort;
  /** 个人智能体的进化口：传了就对够格的化身做同样的大模型改写 + 技能提炼（结果只作补充，不覆盖用户手写画像）。 */
  readonly evolveAvatar?: EvolveAvatarPort;
}

export interface SimulationMemoryResult {
  readonly agents: number;
  readonly memoryItems: number;
  readonly evolved?: number;
  readonly sourcePath?: string;
  readonly skipped?: string;
}

const POLICY = "agent-memory-sink-v1-auto-accept";
const WORLD_KEY = "book:world:推演定论";
const WORLD_LINES = 20;
const PRECEDENT_KEY = "book:simulation:前情";

const queues = new Map<string, Promise<unknown>>();
const settlements = new Map<string, Promise<void>>();

/** 按书串行执行（与 fact-sync 同一做法）。 */
export function recordSimulationMemory(input: RecordSimulationMemoryInput): Promise<SimulationMemoryResult> {
  const previous = queues.get(input.bookId) ?? Promise.resolve();
  let markReady!: () => void;
  const ready = new Promise<void>(resolve => { markReady = resolve; });
  settlements.set(input.bookId, ready);
  const next = previous.catch(() => undefined).then(() => recordSimulationMemoryNow(input, markReady));
  queues.set(input.bookId, next);
  void next.finally(() => {
    markReady();
    if (queues.get(input.bookId) === next) queues.delete(input.bookId);
    if (settlements.get(input.bookId) === ready) settlements.delete(input.bookId);
  }).catch(() => undefined);
  return next;
}

/** 收口对象：书中角色（名册一行）或个人智能体（账号下的化身）。 */
interface SinkTarget {
  readonly uid: string;
  readonly name: string;
  readonly plotWeight: number;
  readonly ownerUserId?: string | null;
  readonly profileExtra?: Readonly<Record<string, unknown>>;
  /** 有值 = 个人智能体：摘要写 user_assistant，进化走 evolveAvatar。 */
  readonly avatar?: UserAvatar;
}

async function loadCast(bookId: string): Promise<ReadonlyArray<SinkTarget>> {
  const bound = await listBookCast(bookId).catch(() => []);
  const cast: ReadonlyArray<AgentRecord> = bound.length ? bound : await listAgents({ origin: `book:${bookId}`, limit: 500 }).catch(() => []);
  // 新轨迹按 UID 收口；旧轨迹只接受无歧义的名称。
  const avatars = (await listBookParticipantAvatars(bookId).catch(() => []))
    .map((avatar): SinkTarget => ({ uid: avatar.uid, name: avatar.name, plotWeight: avatar.plotWeight, profileExtra: avatar.profileExtra, avatar }));
  return [...cast, ...avatars];
}

async function recordSimulationMemoryNow(input: RecordSimulationMemoryInput, markReady: () => void): Promise<SimulationMemoryResult> {
  const canonPolicy = input.canonPolicy ?? (input.stage === "theater" ? "living-overlay" : "canon");
  const isCanon = canonPolicy === "canon";
  const run = distillSimulationRun(input.trajectory, { runId: input.runId, stage: input.stage, ...(input.chapter ? { chapter: input.chapter } : {}) });
  // 全场前情只提炼公开发言；私信仍由双方各自的角色记忆消费。
  const speaking = speechesFromActions((Array.isArray(input.trajectory.actions) ? input.trajectory.actions : [])
    .filter(action => CONTENT_ACTIONS.has(String(action?.action_type ?? ""))));
  const previous = isCanon ? await readOptionalMemory(() => readPrecedent(input.bookId, [PRECEDENT_KEY]), "") : "";
  const compressed = isCanon
    ? (await digestSimulation([
        ...(previous ? [{ agent: "此前推演记忆", content: previous }] : []), ...speaking,
      ], { stage: `memory.${input.stage}`, title: "此前推演记忆", llm: input.llm })).markdown
    : "";
  // 书级导演手册仅收录正史仿真：剧场闲聊不污染小说导演手册。
  if (isCanon) {
    await updateDirectorHandbook(input.bookId, handbook => absorbRun(handbook, run)).catch((error: unknown) => {
      console.warn(`[agent-memory] ${input.bookId} 导演手册更新失败：${message(error)}`);
    });
  }
  const cast = await loadCast(input.bookId);
  const byUid = new Map(cast.map(record => [record.uid, record]));
  const byName = new Map(cast.filter(record => cast.filter(other => other.name === record.name).length === 1).map(record => [record.name, record]));
  const updates: Array<{ record: SinkTarget; digest: AgentMemoryDigest; agent: SimulationRunDigest["agents"][number] }> = [];
  for (const agent of run.agents) {
    const record = agent.uid ? byUid.get(agent.uid) : byName.get(agent.name);
    if (!record || !runHasSubstance(agent)) continue;
    const previous = readAgentMemoryDigest(record.profileExtra);
    const personalRun = record.avatar ? { ...run, runId: `${input.bookId}:${run.runId}` } : run;
    if (isCanon && previous?.runIds.includes(personalRun.runId)) continue;
    updates.push({ record, agent, digest: mergeRunIntoDigest(previous, agent, personalRun) });
  }
  if (!updates.length && (!isCanon || (!run.world.length && !compressed))) return { agents: 0, memoryItems: 0, skipped: "no_agent_substance" };

  // 剧场/非正史活体演绎：只沉淀到隔离的 theater 分支，绝不改写正史人物卡与世界定论。
  if (!isCanon) {
    const owner = (await queryStrict<{ owner_user_id: string }>("SELECT owner_user_id FROM book WHERE slug=$1", [input.bookId]).catch(() => []))[0]?.owner_user_id;
    let theaterItems = 0;
    for (const { record, agent } of updates) {
      const dialogue = [
        ...agent.experiences.map(text => `经历：${text}`),
        ...agent.facts.map(text => `对话要点：${text}`),
        ...agent.fails.map(text => `未成/受阻：${text}`),
      ];
      const shared = !record.avatar && input.trajectory.theaterVisibility !== "direct";
      const personal = [...(shared ? [] : dialogue), ...agent.relations.map(text => `往来：${text}`)];
      const participant = record.avatar?.userId ?? record.ownerUserId;
      const retain = async (lines: string[], context: Parameters<typeof retainAgentExperience>[1]) => {
        if (!lines.length) return;
        try {
          const decision = await retainAgentExperience(requirePool(), context, { ticketId: `${input.bookId}:${input.runId}`,
            title: `剧场演绎 · ${input.bookId}`, report: lines.join("\n") });
          if (decision.accepted) theaterItems++;
        } catch (error) {
          console.warn(`[agent-memory] ${record.name} 剧场隔离沉淀失败：${message(error)}`);
        }
      };
      if (participant) await retain(personal, { ownerId: participant, taskId: `theater:${input.runId}`, agentUid: record.uid,
        namespace: record.avatar ? "user_assistant" : "agent", memoryScope: participantTheaterScope(participant, input.bookId) });
      if (shared && owner) await retain(dialogue, { ownerId: owner, taskId: publicTheaterTaskId(input.runId), agentUid: record.uid,
        namespace: "agent", memoryScope: { ownerId: owner, domain: "book", domainId: input.bookId, branchKey: "theater" } });
    }
    markReady();
    return { agents: updates.length, memoryItems: theaterItems, evolved: 0 };
  }

  const sourcePath = `story/agents/runs/${safeSegment(input.stage)}-${safeSegment(input.runId)}.md`;
  let memoryItems = 0;
  try {
    await putBookFile(input.bookId, sourcePath, renderRunFile(run, updates.map(u => u.agent)) + (compressed ? `\n${compressed}\n` : ""), { memorySources: true });
    memoryItems = await proposeMemories(input.bookId, sourcePath, run, updates, compressed);
    const owner = (await queryStrict<{ owner_user_id: string }>("SELECT owner_user_id FROM book WHERE slug=$1", [input.bookId]))[0]?.owner_user_id;
    const source = owner ? await new AgentMemoryStore(requirePool()).readSource({ ownerId: owner, domain: "book", domainId: input.bookId, branchKey: "main" }, `book-file:${sourcePath}`) : null;
    if (source?.contentHash) for (const update of updates) {
      if (update.record.avatar) {
        try {
          const memory = new UserMemory(requirePool(), update.record.avatar.userId);
          const sourceRef = `avatar-run:${update.record.uid}:${input.bookId}:${input.runId}`;
          const personalSource = await memory.store.recordSource(memory.scope, { commandKey: commandKey(sourceRef, source.revisionId, "source"), sourceRef,
            contentHash: source.contentHash, contentRef: JSON.stringify({ ownerId: owner, bookId: input.bookId, sourceRef: source.sourceRef, revisionId: source.revisionId, contentHash: source.contentHash }) });
          await memory.retain({ commandKey: commandKey(sourceRef, update.record.uid, "user"), key: `experience:${update.record.uid}`, kind: "summary",
            content: [`化身在仿真/剧场中的经历，不能当作现实用户偏好。作品：${input.bookId}，场次：${input.runId}。`,
              ...update.agent.experiences, ...update.agent.relations, ...update.agent.facts.map(text => `仿真确认：${text}`), ...update.agent.fails.map(text => `仿真证伪：${text}`)].join("\n"),
            evidence: { type: "source", sourceRef, revisionId: personalSource.revisionId, contentHash: personalSource.contentHash! } });
        } catch (error) { console.warn(`[agent-memory] ${update.record.name} 用户范围沉淀失败：${message(error)}`); }
      }
      // Book characters already wrote structured `agent:<uid>:经历/关系/底账/手段` into book/main above
      // via proposeMemories(), and readAgentExperience() reads those canonical entries directly—no dual-write needed.
    }
  } catch (error) {
    console.warn(`[agent-memory] ${input.bookId} 本场记忆证据链写入失败（角色卡摘要照常更新）：${message(error)}`);
  }

  const persistDigests = async (afterEvolution = false) => {
    for (const update of updates) {
      try {
        if (update.record.avatar) {
          const profile = await updateUserAssistantProfileExtra(update.record.uid, current => {
            const previous = readAgentMemoryDigest(current);
            const personalRun = { ...run, runId: `${input.bookId}:${run.runId}` };
            const digest = previous?.runIds.includes(personalRun.runId) ? previous : mergeRunIntoDigest(previous, update.agent, personalRun);
            const evolution = afterEvolution && update.digest.lastEvolution?.runId === personalRun.runId
              ? { evolvedSkills: update.digest.evolvedSkills, evolvedAtRuns: update.digest.evolvedAtRuns, lastEvolution: update.digest.lastEvolution,
                evolutionLog: [...new Map([...(digest.evolutionLog ?? []), ...(update.digest.evolutionLog ?? [])].map(entry => [entry.runId, entry])).values()].slice(-EVOLUTION_LOG_LIMIT) }
              : {};
            return { ...current, memoryDigest: { ...digest, ...evolution, memoryRevisions: { ...digest.memoryRevisions, ...update.digest.memoryRevisions } } };
          });
          update.digest = readAgentMemoryDigest(profile)!;
        }
        else await setAgentProfileExtraKey(update.record.uid, "memoryDigest", update.digest);
      } catch (error) {
        console.warn(`[agent-memory] ${update.record.name} 摘要写入失败：${message(error)}`);
      }
    }
  };
  // 先把摘要落卡：进化失败也不能丢本场沉淀。
  await persistDigests();
  markReady(); // 前情已落库，读取方无需等角色进化的模型调用。
  let evolved = 0;
  if (input.evolve || input.evolveAvatar) {
    evolved = await evolveUpdatedAgents(input.bookId, input.runId, updates, input.evolve, input.evolveAvatar, input.chapter);
    if (evolved > 0) await persistDigests(true);
  }
  return { agents: updates.length, memoryItems, sourcePath, evolved };
}

interface MemoryEntry {
  readonly key: string;
  readonly kind: "fact" | "summary" | "note";
  /** 拿到当前已接受版本的内容（可能没有），返回新内容；用于需要在旧版上合并的条目。 */
  readonly content: string | ((head: string | undefined) => string);
  readonly uid?: string;
}

/**
 * 以一个书文件为证据，把一批条目提案并**自动接受**（2026-10-01 拍板）。
 * 书没有属主或还没进记忆来源模式时什么都不写（返回空）。
 */
async function acceptMemories(
  bookId: string,
  sourcePath: string,
  commandSeed: string,
  reason: string,
  entries: readonly MemoryEntry[],
): Promise<{ accepted: number; revisions: Map<string, Record<string, string>> }> {
  const revisions = new Map<string, Record<string, string>>();
  const rows = await queryStrict<{ owner_user_id: string | null; memory_source_version: number }>(
    "SELECT owner_user_id, memory_source_version FROM book WHERE slug=$1", [bookId]);
  const ownerId = rows[0]?.owner_user_id;
  if (!ownerId || rows[0]?.memory_source_version !== 1 || !entries.length) return { accepted: 0, revisions };
  const scope = { ownerId, domain: "book" as const, domainId: bookId, branchKey: "main" };
  const store = new AgentMemoryStore(requirePool());
  const source = await store.readSource(scope, `book-file:${sourcePath}`);
  if (!source || source.deleted || !source.contentHash) return { accepted: 0, revisions };
  const evidence = [{ type: "source" as const, sourceRef: source.sourceRef, revisionId: source.revisionId, contentHash: source.contentHash }];
  const heads = await store.snapshot(scope, entries.map(e => e.key));
  const headOf = new Map(heads.memories.map(memory => [memory.logicalKey, memory]));
  const audit = { actorId: "simulation-sink", reason, policyVersion: POLICY };
  let accepted = 0;
  for (const entry of entries) {
    const head = headOf.get(entry.key);
    const content = typeof entry.content === "function" ? entry.content(head?.content) : entry.content;
    if (!content.trim() || head?.content === content) continue;
    try {
      const candidate = await store.propose(scope, {
        commandKey: commandKey(commandSeed, entry.key, "propose"),
        logicalKey: entry.key, kind: entry.kind, content,
        expectedRevision: head?.revisionId ?? null, evidence, audit,
      });
      const decision = await store.accept(scope, { commandKey: commandKey(commandSeed, entry.key, "accept"), revisionId: candidate.revisionId, audit });
      if (decision.status !== "accepted") {
        console.warn(`[agent-memory] ${entry.key} 未接受：${decision.status}`);
        continue;
      }
      accepted += 1;
      if (entry.uid) revisions.set(entry.uid, { ...(revisions.get(entry.uid) ?? {}), [entry.key]: decision.revisionId });
    } catch (error) {
      console.warn(`[agent-memory] ${entry.key} 提案失败：${message(error)}`);
    }
  }
  return { accepted, revisions };
}

async function proposeMemories(
  bookId: string,
  sourcePath: string,
  run: SimulationRunDigest,
  updates: Array<{ record: SinkTarget; digest: AgentMemoryDigest }>,
  compressed: string,
): Promise<number> {
  const entries: MemoryEntry[] = [];
  if (compressed) entries.push({ key: PRECEDENT_KEY, kind: "summary", content: compressed });
  for (const { record, digest } of updates) {
    const who = `${record.name}（${record.uid}）`;
    const lines = (items: ReadonlyArray<{ text: string }>) => items.map(item => `- ${item.text}`).join("\n");
    if (digest.experiences.length) entries.push({ uid: record.uid, key: `agent:${record.uid}:经历`, kind: "note", content: `${who}的推演经历：\n${lines(digest.experiences)}` });
    if (digest.relations.length) entries.push({ uid: record.uid, key: `agent:${record.uid}:关系`, kind: "note", content: `${who}的私下往来：\n${lines(digest.relations)}` });
    if (digest.facts.length || digest.fails.length) {
      entries.push({ uid: record.uid, key: `agent:${record.uid}:底账`, kind: "fact", content: [
        `${who}的底账：`,
        ...(digest.facts.length ? ["确认过：", lines(digest.facts)] : []),
        ...(digest.fails.length ? ["已证伪（别再试）：", lines(digest.fails)] : []),
      ].join("\n") });
    }
    // 手段以大模型提炼版为准；还没进化过的角色先放统计出来的倾向。
    if (!digest.evolvedSkills?.length && digest.skills.length) {
      entries.push({ uid: record.uid, key: `agent:${record.uid}:手段`, kind: "summary", content: `${who}被多场印证的行为倾向：\n${lines(digest.skills)}` });
    }
  }
  if (run.world.length) {
    entries.push({ key: WORLD_KEY, kind: "fact", content: (head) => {
      const previous = head?.split("\n").filter(line => line.startsWith("- ")).map(line => line.slice(2)) ?? [];
      const merged = [...new Set([...previous, ...run.world])].slice(-WORLD_LINES);
      return `仿真推演沉淀的世界定论：\n${merged.map(line => `- ${line}`).join("\n")}`;
    } });
  }
  const { accepted, revisions } = await acceptMemories(bookId, sourcePath, run.runId, `${stageLabel(run.stage)} ${run.runId} 沉淀`, entries);
  for (const update of updates) {
    const own = revisions.get(update.record.uid);
    if (own) update.digest = { ...update.digest, memoryRevisions: { ...(update.digest.memoryRevisions ?? {}), ...own } };
  }
  return accepted;
}

// ---------------------------------------------------------------------------
// 进化：记忆 → 大模型改写画像 + 提炼技能（docs/product-positioning.md 第三节）
// ---------------------------------------------------------------------------

/** 调用方注入的改写口（studio 侧走 AgentSync.evolveFromMemory：快照 + 图谱 + 名册三处一致）。 */
export type EvolveAgentPort = (name: string, memory: string) => Promise<AgentRewriteResult | null>;
/** 化身进化口：调用方把"用户手写画像 + 上次进化补充"拼成旧卡交给大模型，只返回结果，不落盘。 */
export type EvolveAvatarPort = (avatar: UserAvatar, memory: string) => Promise<AgentRewriteResult | null>;

async function evolveUpdatedAgents(
  bookId: string,
  runId: string,
  updates: ReadonlyArray<{ record: SinkTarget; digest: AgentMemoryDigest }>,
  evolve: EvolveAgentPort | undefined,
  evolveAvatar: EvolveAvatarPort | undefined,
  chapter?: number,
): Promise<number> {
  const chosen = updates
    .filter(update => shouldEvolve(update.digest, update.record.plotWeight))
    .sort((a, b) => b.record.plotWeight - a.record.plotWeight)
    .slice(0, EVOLUTION_POLICY.maxAgentsPerRun);
  let evolved = 0;
  for (const update of chosen) {
    let result: AgentRewriteResult | null = null;
    const { record } = update;
    try {
      const memory = renderDigestForEvolution(update.digest);
      if (record.avatar) result = evolveAvatar ? await evolveAvatar(record.avatar, memory) : null;
      else result = evolve ? await evolve(record.name, memory) : null;
    } catch (error) {
      console.warn(`[agent-memory] ${record.name} 进化失败：${message(error)}`);
    }
    if (!result) continue;
    if (record.avatar) {
      // 化身只存"进化补充"：用户手写的 persona/bio 是用户本人的口径，不能被模型改掉。
      const evolvedProfile = Object.fromEntries(EVOLVED_FIELDS.flatMap(field => result!.card[field] ? [[field, String(result!.card[field])]] : []));
      await setUserAssistantProfileExtraKey(record.uid, "evolvedProfile", { ...evolvedProfile, at: new Date().toISOString(), runId, bookId })
        .catch((error: unknown) => console.warn(`[agent-memory] ${record.name} 进化补充写入失败：${message(error)}`));
    }
    const evolutionPath = `story/agents/evolution/${safeSegment(record.uid)}-${safeSegment(runId)}.md`;
    const skillLines = result.skills.map(skill => `- ${skill.situation} → ${skill.tactic}${skill.evidence ? `（依据：${skill.evidence}）` : ""}`);
    try {
      await putBookFile(bookId, evolutionPath, renderEvolutionFile(record.name, runId, result), { memorySources: true });
      const who = `${record.name}（${record.uid}）`;
      const chapterSnapshotEntry: MemoryEntry[] = typeof chapter === "number" && chapter > 0 ? [{
        uid: record.uid,
        key: `${canonProfileKey(record.uid)}:${encodeURIComponent(runId)}`,
        kind: "summary" as const,
        content: JSON.stringify({ chapter, runId, before: canonProfileFields(result.before), after: canonProfileFields(result.card) }),
      }] : [];
      const { revisions } = await acceptMemories(bookId, evolutionPath, `${runId}:evolve`, `${record.name} 进化（${runId}）`, [
        { uid: record.uid, key: `agent:${record.uid}:画像`, kind: "summary", content: [
          `${who}的当前画像（${result.changes || "按历次推演改写"}）：`,
          ...EVOLVED_FIELDS.flatMap(field => result!.card[field] ? [`- ${field}：${String(result!.card[field])}`] : []),
          "上一版（可回滚）：",
          ...EVOLVED_FIELDS.flatMap(field => result!.before[field] ? [`- ${field}：${String(result!.before[field])}`] : []),
        ].join("\n") },
        ...chapterSnapshotEntry,
        ...(skillLines.length ? [{ uid: record.uid, key: `agent:${record.uid}:手段`, kind: "summary" as const, content: `${who}的手段（历次推演提炼）：\n${skillLines.join("\n")}` }] : []),
      ]);
      const own = revisions.get(record.uid);
      if (own) update.digest = { ...update.digest, memoryRevisions: { ...(update.digest.memoryRevisions ?? {}), ...own } };
    } catch (error) {
      console.warn(`[agent-memory] ${record.name} 进化证据链写入失败（画像已改写）：${message(error)}`);
    }
    const evolutionRunId = record.avatar ? `${bookId}:${runId}` : runId;
    update.digest = {
      ...update.digest,
      ...(result.skills.length ? { evolvedSkills: result.skills } : {}),
      evolvedAtRuns: update.digest.stats.runs,
      lastEvolution: { at: new Date().toISOString(), runId: evolutionRunId, changes: result.changes },
      evolutionLog: [
        ...(update.digest.evolutionLog ?? []),
        { at: new Date().toISOString(), runId: evolutionRunId, runs: update.digest.stats.runs, changes: result.changes },
      ].slice(-EVOLUTION_LOG_LIMIT),
    };
    evolved += 1;
  }
  return evolved;
}

const EVOLVED_FIELDS = ["persona", "bio", "goal", "conflict", "abilities", "relationships", "growth"] as const;

function renderEvolutionFile(name: string, runId: string, result: AgentRewriteResult): string {
  const lines = [`# ${name} 进化记录`, "", `> runId: ${runId} · 大模型依据历次推演记忆改写画像并提炼技能。本文件是记忆 v2 的证据来源，不要手改。`, "", `改动：${result.changes || "（未说明）"}`, "", "## 改写后"];
  for (const field of EVOLVED_FIELDS) if (result.card[field]) lines.push(`- ${field}：${String(result.card[field])}`);
  lines.push("", "## 上一版");
  for (const field of EVOLVED_FIELDS) if (result.before[field]) lines.push(`- ${field}：${String(result.before[field])}`);
  if (result.skills.length) {
    lines.push("", "## 技能");
    for (const skill of result.skills) lines.push(`- ${skill.situation} → ${skill.tactic}${skill.evidence ? `（依据：${skill.evidence}）` : ""}`);
  }
  return `${lines.join("\n")}\n`;
}

function renderRunFile(run: SimulationRunDigest, agents: SimulationRunDigest["agents"]): string {
  const lines = [
    `# ${stageLabel(run.stage)}沉淀${run.chapter ? `（第 ${run.chapter} 章）` : ""}`,
    "",
    `> runId: ${run.runId} · 仿真收口器规则版提炼（零 LLM）。本文件是记忆 v2 的证据来源，不要手改。`,
  ];
  for (const agent of agents) {
    lines.push("", `## ${agent.name}`);
    for (const text of agent.experiences) lines.push(`- 经历：${text}`);
    for (const text of agent.relations) lines.push(`- 往来：${text}`);
    for (const text of agent.facts) lines.push(`- 确认：${text}`);
    for (const text of agent.fails) lines.push(`- 证伪：${text}`);
  }
  if (run.world.length) {
    lines.push("", "## 世界定论");
    for (const text of run.world) lines.push(`- ${text}`);
  }
  return `${lines.join("\n")}\n`;
}

function commandKey(runId: string, key: string, op: string): string {
  return createHash("sha256").update(`agent-memory-sink\0${runId}\0${key}\0${op}`).digest("hex");
}

/**
 * 读本书沉淀的世界推演定论（2026-10-09 老板定调：仿真前后必须串起来）。
 * 下一场仿真开跑时把这段作为「前情提要」注入引导——没有它，每场推演都从零掷骰子，
 * 上一场"张三李四结仇"的结论这一场完全不知道。与 {@link recordSimulationMemory} 的
 * WORLD_KEY 写入端同库同 key：写进去的定论终于有了读者。
 * 失败返回空串——前情是增强，不能阻塞仿真。
 */
export async function readWorldConsensus(bookId: string): Promise<string> {
  const pending = settlements.get(bookId);
  if (pending && !await readOptionalMemory(async () => { await pending; return true; }, false)) {
    console.warn(`[agent-memory] ${bookId} 前情沉淀尚未完成，先用已接受记忆继续`);
  }
  return readOptionalMemory(() => readPrecedent(bookId, [WORLD_KEY, PRECEDENT_KEY]), "");
}

async function readPrecedent(bookId: string, keys: string[]): Promise<string> {
  try {
    const rows = await queryStrict<{ owner_user_id: string | null; memory_source_version: number }>(
      "SELECT owner_user_id, memory_source_version FROM book WHERE slug=$1", [bookId]);
    const ownerId = rows[0]?.owner_user_id;
    if (!ownerId || rows[0]?.memory_source_version !== 1) return "";
    const store = new AgentMemoryStore(requirePool());
    const snapshot = await store.snapshot(
      { ownerId, domain: "book", domainId: bookId, branchKey: "main" },
      keys,
    );
    const content = snapshot.memories.map(memory => memory.content.trim()).filter(Boolean).join("\n\n");
    return content ? content : "";
  } catch (error) {
    console.warn(`[agent-memory] ${bookId} 读推演定论失败（按无前情继续）：${message(error)}`);
    return "";
  }
}

function safeSegment(value: string): string {
  return value.replace(/[^\w.-]+/gu, "_").slice(0, 80) || "run";
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
