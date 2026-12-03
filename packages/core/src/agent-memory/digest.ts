/**
 * 智能体记忆摘要（纯函数，零 LLM）。
 *
 * 定位见 docs/product-positioning.md 第三节：智能体 = 身份 + 画像 + 独立记忆 + 技能。
 * 一场仿真结束 → 按角色提炼本场表现（distillSimulationRun）→ 并入该角色的摘要
 * （mergeRunIntoDigest）→ 摘要挂在角色卡 profile_extra.memoryDigest，
 * 仿真 / 召唤智能体 / 专家团 / 剧场 / 专家咨询进场时渲染（renderAgentMemoryDigest）。
 *
 * 摘要是有界的：经历、关系、底账各自只留最近若干条，更早的留在记忆 v2 的修订历史里
 * （不删，可追溯），所以 prompt 体积不随卷数增长。
 */

export interface DigestLine {
  readonly text: string;
  readonly runId: string;
  readonly stage: string;
  readonly chapter?: number;
}

/** 技能 = 被多场印证的行为模式；evidenceRuns 是印证场数。 */
export interface DigestSkill {
  readonly key: string;
  readonly text: string;
  readonly evidenceRuns: number;
  readonly lastRunId: string;
}

export interface DigestStats {
  readonly runs: number;
  /** 本场至少出手一次（非 do_nothing）的场数。 */
  readonly activeRuns: number;
  readonly dmRuns: number;
  readonly postRuns: number;
  readonly dmSent: number;
  readonly dmReceived: number;
  readonly posts: number;
}

/** 一条被反复推进的行动线（CLAIM 按字面相似归并）。 */
export interface DigestThread {
  readonly text: string;
  readonly runs: number;
  readonly lastRunId: string;
}

export interface AgentMemoryDigest {
  readonly version: 1;
  readonly updatedAt: string;
  readonly lastRunId: string;
  readonly runIds: readonly string[];
  readonly experiences: readonly DigestLine[];
  readonly relations: readonly DigestLine[];
  readonly facts: readonly DigestLine[];
  readonly fails: readonly DigestLine[];
  readonly skills: readonly DigestSkill[];
  readonly threads: readonly DigestThread[];
  /** 私信往来对象 → 累计条数。 */
  readonly contacts: Readonly<Record<string, number>>;
  readonly stats: DigestStats;
  /** 记忆 v2 里对应条目的 logicalKey → 已接受 revisionId（证据链入口）。 */
  readonly memoryRevisions?: Readonly<Record<string, string>>;
  /**
   * 大模型提炼的技能（情境 → 惯用手段 + 依据），由进化步骤写入；
   * 有它时进场渲染用它，规则版 skills 只做兜底。
   */
  readonly evolvedSkills?: ReadonlyArray<{ readonly situation: string; readonly tactic: string; readonly evidence: string }>;
  /** 上次进化（改写画像 + 提炼技能）时累计到第几场。 */
  readonly evolvedAtRuns?: number;
  readonly lastEvolution?: { readonly at: string; readonly runId: string; readonly changes: string };
  /** 最近若干次进化（画像改写 + 技能提炼）的记录，给作者看「它是怎么长成这样的」。 */
  readonly evolutionLog?: ReadonlyArray<{ readonly at: string; readonly runId: string; readonly runs: number; readonly changes: string }>;
}

/** 一个角色在一场仿真里的表现（distill 的输出，merge 的输入）。 */
export interface AgentRunDigest {
  readonly uid?: string;
  readonly name: string;
  readonly experiences: readonly string[];
  readonly relations: readonly string[];
  readonly facts: readonly string[];
  readonly fails: readonly string[];
  readonly claims: readonly string[];
  readonly dmSentTo: Readonly<Record<string, number>>;
  readonly dmReceivedFrom: Readonly<Record<string, number>>;
  readonly posts: number;
  readonly active: boolean;
}

export interface SimulationRunDigest {
  readonly runId: string;
  readonly stage: string;
  readonly chapter?: number;
  readonly agents: readonly AgentRunDigest[];
  /** 世界级：导演事件 + 各角色确认的事实（去重）。 */
  readonly world: readonly string[];
}

export const DIGEST_LIMITS = {
  experiences: 12,
  relations: 8,
  facts: 8,
  fails: 8,
  threads: 10,
  runIds: 50,
  /** 每场每角色最多提炼几条经历。 */
  experiencesPerRun: 3,
  relationsPerRun: 2,
  /** 技能印证门槛：同一行为模式出现在至少这么多场里。 */
  skillMinRuns: 3,
  lineChars: 90,
} as const;

const STAGE_LABELS: Readonly<Record<string, string>> = {
  outline: "大纲前推演",
  volume: "卷前推演",
  chapter_plan: "卷纲推演",
  worldview: "世界观推演",
  character: "角色推演",
  chapter: "章前预演",
  agent_tool: "局部推演",
  theater: "剧场群聊",
};

export function stageLabel(stage: string): string {
  return STAGE_LABELS[stage] ?? stage;
}

const clip = (text: string, max: number = DIGEST_LIMITS.lineChars): string => {
  const flat = text.replace(/\s+/gu, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;

export const CONTENT_ACTIONS = new Set(["create_post", "create_comment", "quote_post"]);

/**
 * 从 trajectory.json 提炼一场仿真的角色表现（规则版，零 LLM）。
 * 只看结构化字段：actions / board_log / dm_log / director_events。
 */
export function distillSimulationRun(
  trajectory: Readonly<Record<string, unknown>>,
  meta: { readonly runId: string; readonly stage: string; readonly chapter?: number },
): SimulationRunDigest {
  const byName = new Map<string, {
    posts: string[]; claims: string[]; facts: string[]; fails: string[];
    dmSent: Map<string, string[]>; dmReceived: Map<string, number>; active: boolean;
  }>();
  const agentOf = (name: string) => {
    let entry = byName.get(name);
    if (!entry) {
      entry = { posts: [], claims: [], facts: [], fails: [], dmSent: new Map(), dmReceived: new Map(), active: false };
      byName.set(name, entry);
    }
    return entry;
  };

  const configs = Array.isArray(trajectory.agent_configs) ? trajectory.agent_configs : [];
  const ids = new Map<string, string>();
  const names = new Map<string, string[]>();
  const labels = new Map<string, string>();
  const uids = new Map<string, string>();
  for (const cfg of configs) {
    const row = record(cfg);
    const name = String(row?.name ?? "").trim();
    const uid = String(row?.agent_uid ?? row?.uid ?? "").trim();
    const key = uid || name;
    if (!key) continue;
    labels.set(key, name); if (uid) uids.set(key, uid);
    if (row?.agent_id !== undefined) ids.set(String(row.agent_id), key);
    names.set(name, [...(names.get(name) ?? []), key]);
    agentOf(key);
  }
  const identity = (row: Record<string, unknown> | null, nameField = "agent_name", idField = "agent_id", uidField = "agent_uid") => {
    const uid = String(row?.[uidField] ?? "").trim();
    if (uid) return uids.has(uid) ? uid : "";
    if (row?.[idField] !== undefined && ids.has(String(row[idField]))) return ids.get(String(row[idField]))!;
    const name = String(row?.[nameField] ?? "").trim();
    const matches = names.get(name);
    return matches ? matches.length === 1 ? matches[0]! : "" : name;
  };

  for (const raw of Array.isArray(trajectory.actions) ? trajectory.actions : []) {
    const action = record(raw);
    const name = identity(action);
    const type = String(action?.action_type ?? "");
    if (!name || !type || type === "do_nothing") continue;
    const entry = agentOf(name);
    entry.active = true;
    const content = String(record(action?.action_args)?.content ?? "").trim();
    if (CONTENT_ACTIONS.has(type) && content) entry.posts.push(content);
  }

  for (const raw of Array.isArray(trajectory.board_log) ? trajectory.board_log : []) {
    const row = record(raw);
    const name = identity(row);
    const text = String(row?.text ?? "").trim();
    if (!name || !text) continue;
    const entry = agentOf(name);
    const kind = String(row?.kind ?? "");
    if (kind === "CLAIM") entry.claims.push(text);
    else if (kind === "FACT") entry.facts.push(text);
    else if (kind === "FAIL") entry.fails.push(text);
  }

  const dmLog = record(trajectory.dm_log);
  for (const rows of dmLog ? Object.values(dmLog) : []) {
    for (const raw of Array.isArray(rows) ? rows : []) {
      const row = record(raw);
      const sender = identity(row, "sender", "sender_id", "sender_uid");
      const receiver = identity(row, "receiver", "receiver_id", "receiver_uid");
      const content = String(row?.content ?? "").trim();
      if (!sender || !receiver || !content) continue;
      const from = agentOf(sender);
      from.active = true;
      from.dmSent.set(receiver, [...(from.dmSent.get(receiver) ?? []), content]);
      const to = agentOf(receiver);
      to.dmReceived.set(sender, (to.dmReceived.get(sender) ?? 0) + 1);
    }
  }

  const label = stageLabel(meta.stage);
  const where = meta.chapter ? `${label}·第${meta.chapter}章` : label;
  const agents: AgentRunDigest[] = [];
  for (const [key, entry] of byName) {
    const name = labels.get(key) ?? key;
    // 经历：先放本场推进的行动线（它说明"这个角色在干什么"），再放最有分量的公开发言。
    const experiences = [
      ...entry.claims.slice(-2).map(text => `[${where}] 推进：${clip(text)}`),
      ...[...entry.posts].sort((a, b) => b.length - a.length).slice(0, 2).map(text => `[${where}] 公开表态：${clip(text)}`),
    ].slice(0, DIGEST_LIMITS.experiencesPerRun);
    const relations = [...entry.dmSent.entries()]
      .sort((a, b) => b[1].length - a[1].length)
      .slice(0, DIGEST_LIMITS.relationsPerRun)
      .map(([to, contents]) => `[${where}] 私下联络${labels.get(to) ?? to}：${clip(contents[contents.length - 1]!, 70)}`);
    agents.push({
      name, ...(uids.has(key) ? { uid: uids.get(key) } : {}),
      experiences,
      relations,
      facts: entry.facts.map(text => clip(text)),
      fails: entry.fails.map(text => clip(text)),
      claims: entry.claims.map(text => clip(text)),
      dmSentTo: Object.fromEntries([...entry.dmSent.entries()].map(([to, contents]) => [to, contents.length])),
      dmReceivedFrom: Object.fromEntries(entry.dmReceived),
      posts: entry.posts.length,
      active: entry.active,
    });
  }

  const world = new Set<string>();
  for (const raw of Array.isArray(trajectory.director_events) ? trajectory.director_events : []) {
    const text = String(record(raw)?.event_text ?? "").trim();
    if (text) world.add(`[${where}] ${clip(text)}`);
  }
  for (const agent of agents) for (const fact of agent.facts) world.add(`[${where}] ${agent.name}确认：${fact}`);

  return {
    runId: meta.runId,
    stage: meta.stage,
    ...(meta.chapter ? { chapter: meta.chapter } : {}),
    agents,
    world: [...world].slice(-12),
  };
}

/** 本场有没有值得沉淀的东西（全员 do_nothing 的场不写）。 */
export function runHasSubstance(agent: AgentRunDigest): boolean {
  return agent.active || agent.experiences.length > 0 || agent.facts.length > 0 || agent.fails.length > 0;
}

export function emptyDigest(): AgentMemoryDigest {
  return {
    version: 1, updatedAt: "", lastRunId: "", runIds: [],
    experiences: [], relations: [], facts: [], fails: [], skills: [], threads: [], contacts: {},
    stats: { runs: 0, activeRuns: 0, dmRuns: 0, postRuns: 0, dmSent: 0, dmReceived: 0, posts: 0 },
  };
}

/** 从卡片 profile_extra 读摘要（不认识的形状当空）。 */
export function readAgentMemoryDigest(profileExtra: unknown): AgentMemoryDigest | null {
  const digest = record(record(profileExtra)?.memoryDigest);
  if (!digest || digest.version !== 1 || !Array.isArray(digest.runIds)) return null;
  return { ...emptyDigest(), ...digest } as AgentMemoryDigest;
}

/** 字面相似度（中文按双字切分的 Jaccard），用来把措辞不同的同一条行动线归并。 */
export function textSimilarity(a: string, b: string): number {
  const grams = (text: string) => {
    const flat = text.replace(/[\s\p{P}]/gu, "");
    const out = new Set<string>();
    for (let i = 0; i < flat.length - 1; i += 1) out.add(flat.slice(i, i + 2));
    return out;
  };
  const left = grams(a);
  const right = grams(b);
  if (!left.size || !right.size) return 0;
  let shared = 0;
  for (const gram of left) if (right.has(gram)) shared += 1;
  return shared / (left.size + right.size - shared);
}

const THREAD_SIMILARITY = 0.3;

function appendLines(previous: readonly DigestLine[], texts: readonly string[], run: SimulationRunDigest, limit: number): DigestLine[] {
  const seen = new Set(previous.map(line => line.text));
  const added = texts.filter(text => !seen.has(text)).map(text => ({
    text, runId: run.runId, stage: run.stage, ...(run.chapter ? { chapter: run.chapter } : {}),
  }));
  return [...previous, ...added].slice(-limit);
}

/**
 * 把一场的表现并入角色摘要。同一 runId 重复并入是幂等的（直接返回原摘要）。
 * 技能按规则从累计统计里长出来：只有被 ≥ skillMinRuns 场印证的模式才算技能。
 */
export function mergeRunIntoDigest(
  previous: AgentMemoryDigest | null,
  agent: AgentRunDigest,
  run: SimulationRunDigest,
  now: Date = new Date(),
): AgentMemoryDigest {
  const base = previous ?? emptyDigest();
  if (base.runIds.includes(run.runId)) return base;

  const dmSent = Object.values(agent.dmSentTo).reduce((sum, n) => sum + n, 0);
  const dmReceived = Object.values(agent.dmReceivedFrom).reduce((sum, n) => sum + n, 0);
  const stats: DigestStats = {
    runs: base.stats.runs + 1,
    activeRuns: base.stats.activeRuns + (agent.active ? 1 : 0),
    dmRuns: base.stats.dmRuns + (dmSent > 0 ? 1 : 0),
    postRuns: base.stats.postRuns + (agent.posts > 0 ? 1 : 0),
    dmSent: base.stats.dmSent + dmSent,
    dmReceived: base.stats.dmReceived + dmReceived,
    posts: base.stats.posts + agent.posts,
  };

  const rawContacts: Record<string, number> = { ...base.contacts };
  for (const [name, n] of Object.entries(agent.dmSentTo)) rawContacts[name] = (rawContacts[name] ?? 0) + n;
  for (const [name, n] of Object.entries(agent.dmReceivedFrom)) rawContacts[name] = (rawContacts[name] ?? 0) + n;
  // Cap contacts map to top 24 most frequent contacts so long-running books never bloat JSONB.
  const contacts: Record<string, number> = Object.fromEntries(
    Object.entries(rawContacts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 24),
  );

  // 行动线归并：本场每条 CLAIM 找最相似的旧线，够像就算同一条线又推进了一场。
  const threads = base.threads.map(thread => ({ ...thread }));
  const touched = new Set<number>();
  for (const claim of agent.claims) {
    let best = -1;
    let bestScore = 0;
    threads.forEach((thread, index) => {
      const score = textSimilarity(thread.text, claim);
      if (score > bestScore) { bestScore = score; best = index; }
    });
    if (best >= 0 && bestScore >= THREAD_SIMILARITY) {
      if (!touched.has(best)) threads[best] = { text: claim, runs: threads[best]!.runs + 1, lastRunId: run.runId };
      touched.add(best);
    } else {
      threads.push({ text: claim, runs: 1, lastRunId: run.runId });
      touched.add(threads.length - 1);
    }
  }
  const keptThreads = threads
    .sort((a, b) => b.runs - a.runs || (a.lastRunId === run.runId ? -1 : 1))
    .slice(0, DIGEST_LIMITS.threads);

  const digest: AgentMemoryDigest = {
    version: 1,
    updatedAt: now.toISOString(),
    lastRunId: run.runId,
    runIds: [...base.runIds, run.runId].slice(-DIGEST_LIMITS.runIds),
    experiences: appendLines(base.experiences, agent.experiences, run, DIGEST_LIMITS.experiences),
    relations: appendLines(base.relations, agent.relations, run, DIGEST_LIMITS.relations),
    facts: appendLines(base.facts, agent.facts, run, DIGEST_LIMITS.facts),
    fails: appendLines(base.fails, agent.fails, run, DIGEST_LIMITS.fails),
    threads: keptThreads,
    contacts,
    stats,
    skills: [],
    ...(base.memoryRevisions ? { memoryRevisions: base.memoryRevisions } : {}),
    ...(base.evolvedSkills ? { evolvedSkills: base.evolvedSkills } : {}),
    ...(base.evolvedAtRuns !== undefined ? { evolvedAtRuns: base.evolvedAtRuns } : {}),
    ...(base.lastEvolution ? { lastEvolution: base.lastEvolution } : {}),
    ...(base.evolutionLog ? { evolutionLog: base.evolutionLog } : {}),
  };
  return { ...digest, skills: deriveSkills(digest, base.skills, run.runId) };
}

/** 规则版技能：从累计统计与反复推进的行动线里长出来。 */
export function deriveSkills(digest: AgentMemoryDigest, previous: readonly DigestSkill[], runId: string): DigestSkill[] {
  const { stats } = digest;
  const min = DIGEST_LIMITS.skillMinRuns;
  const candidates: Array<{ key: string; text: string; evidenceRuns: number }> = [];
  if (stats.dmRuns >= min && stats.dmRuns / Math.max(1, stats.activeRuns) >= 0.5) {
    candidates.push({ key: "dm", text: `惯用私信暗中串联，不在公开场合摊牌（${stats.runs} 场里 ${stats.dmRuns} 场主动私联）`, evidenceRuns: stats.dmRuns });
  }
  if (stats.postRuns >= min && stats.postRuns / Math.max(1, stats.activeRuns) >= 0.6) {
    candidates.push({ key: "public", text: `习惯公开发声、借舆论造势（${stats.runs} 场里 ${stats.postRuns} 场公开表态）`, evidenceRuns: stats.postRuns });
  }
  if (stats.runs >= min && stats.activeRuns / stats.runs <= 0.3) {
    candidates.push({ key: "watch", text: `多观望少出手，只在被卷入时才动（${stats.runs} 场里只出手 ${stats.activeRuns} 场）`, evidenceRuns: stats.runs - stats.activeRuns });
  }
  for (const [name, count] of Object.entries(digest.contacts)) {
    if (count >= min * 2) candidates.push({ key: `contact:${name}`, text: `与${name}私下往来频繁（累计 ${count} 条私信），是固定的暗线对象`, evidenceRuns: count });
  }
  for (const thread of digest.threads) {
    if (thread.runs >= min) candidates.push({ key: `thread:${thread.text.slice(0, 24)}`, text: `长期经营的行动线：${thread.text}（推进过 ${thread.runs} 场）`, evidenceRuns: thread.runs });
  }
  const before = new Map(previous.map(skill => [skill.key, skill]));
  return candidates
    .sort((a, b) => b.evidenceRuns - a.evidenceRuns)
    .slice(0, 6)
    .map(candidate => ({
      ...candidate,
      lastRunId: before.get(candidate.key)?.evidenceRuns === candidate.evidenceRuns ? before.get(candidate.key)!.lastRunId : runId,
    }));
}

/**
 * 渲染成进场时注入 prompt 的块。放在角色画像之后、一场之内不变（可吃前缀缓存）。
 * maxChars 是硬上限：越往后写记忆越多，但注入体积有界。
 */
export function renderAgentMemoryDigest(digest: AgentMemoryDigest | null, maxChars = 900): string {
  if (!digest || digest.stats.runs === 0) return "";
  const sections: string[] = [`# 你的来历与手段（历次推演沉淀·${digest.stats.runs} 场）`];
  if (digest.evolvedSkills?.length) {
    sections.push(`手段（历次推演提炼）：\n${digest.evolvedSkills.map(s => `- ${s.situation} → ${s.tactic}`).join("\n")}`);
  } else if (digest.skills.length) {
    sections.push(`手段（被多场印证）：\n${digest.skills.map(s => `- ${s.text}`).join("\n")}`);
  }
  if (digest.fails.length) sections.push(`吃过的亏（已证伪，别再试）：\n${digest.fails.slice(-4).map(l => `- ${l.text}`).join("\n")}`);
  if (digest.facts.length) sections.push(`你确认过的事：\n${digest.facts.slice(-4).map(l => `- ${l.text}`).join("\n")}`);
  if (digest.experiences.length) sections.push(`最近的经历：\n${digest.experiences.slice(-5).map(l => `- ${l.text}`).join("\n")}`);
  if (digest.relations.length) sections.push(`私下往来：\n${digest.relations.slice(-3).map(l => `- ${l.text}`).join("\n")}`);
  let out = sections.join("\n");
  // 超长时从末尾的段落开始丢（私下往来 → 经历 → …），保证手段与底账留在块里。
  while (out.length > maxChars && sections.length > 2) {
    sections.splice(sections.length - 1, 1);
    out = sections.join("\n");
  }
  return out.length > maxChars ? `${out.slice(0, maxChars - 1)}…` : out;
}

/** 名册一行里的简短提示（专家团花名册用）。 */
export function digestHeadline(digest: AgentMemoryDigest | null): string {
  if (!digest || digest.stats.runs === 0) return "";
  const evolved = digest.evolvedSkills?.[0];
  const skill = evolved ? `${evolved.situation} → ${evolved.tactic}` : digest.skills[0]?.text;
  return skill ? `历经 ${digest.stats.runs} 场推演；${skill}` : `历经 ${digest.stats.runs} 场推演`;
}

/** 从名册记录或投影卡片里取摘要（profileExtra 可能已被摊平进卡片）。 */
export function digestFromCard(card: Readonly<Record<string, unknown>> | { readonly profileExtra?: unknown }): AgentMemoryDigest | null {
  const source = card as Record<string, unknown>;
  return readAgentMemoryDigest(source.profileExtra) ?? readAgentMemoryDigest({ memoryDigest: source.memoryDigest });
}

/**
 * 智能体档案交给模型时：原始摘要 JSON 换成渲染好的「来历与手段」文字（短、模型直接可用）。
 * 召唤智能体 / 专家团 / 读专家档案等主动调用路径统一走这里。
 */
export function agentCardWithMemory<T extends { readonly profileExtra?: Readonly<Record<string, unknown>> }>(
  record: T, maxChars = 1500,
): Omit<T, "profileExtra"> & { profileExtra: Record<string, unknown>; memory?: string } {
  const { memoryDigest: _digest, ...profileExtra } = record.profileExtra ?? {};
  const memory = renderAgentMemoryDigest(readAgentMemoryDigest(record.profileExtra), maxChars);
  return { ...record, profileExtra, ...(memory ? { memory } : {}) };
}

export const EVOLUTION_POLICY = {
  /** 距上次进化又累计了这么多场才再进化一次（控制大模型调用次数）。 */
  everyRuns: 2,
  /** 主要角色（剧情权重 ≥ 此值）第一场后就进化，其余角色等累计到 everyRuns。 */
  majorWeight: 80,
  /** 一次收口最多进化几个角色（按剧情权重取前 N）。 */
  maxAgentsPerRun: 6,
} as const;

/** 这个角色这次该不该进化（改写画像 + 提炼技能）。 */
export function shouldEvolve(digest: AgentMemoryDigest | null, plotWeight: number): boolean {
  if (!digest || digest.stats.activeRuns === 0) return false;
  const since = digest.stats.runs - (digest.evolvedAtRuns ?? 0);
  if (digest.evolvedAtRuns === undefined && plotWeight >= EVOLUTION_POLICY.majorWeight) return since >= 1;
  return since >= EVOLUTION_POLICY.everyRuns;
}

/** 交给进化模型的完整记忆（比进场渲染更全：带统计、行动线、往来对象）。 */
export function renderDigestForEvolution(digest: AgentMemoryDigest): string {
  const lines: string[] = [`累计参与推演 ${digest.stats.runs} 场，出手 ${digest.stats.activeRuns} 场；公开表态 ${digest.stats.posts} 次，私信发出 ${digest.stats.dmSent} 条、收到 ${digest.stats.dmReceived} 条。`];
  const section = (title: string, items: readonly string[]) => { if (items.length) lines.push(`${title}：`, ...items.map(item => `- ${item}`)); };
  section("经历", digest.experiences.map(l => l.text));
  section("私下往来", digest.relations.map(l => l.text));
  section("确认过的事", digest.facts.map(l => l.text));
  section("吃过的亏（已证伪）", digest.fails.map(l => l.text));
  section("反复推进的行动线", digest.threads.map(t => `${t.text}（${t.runs} 场）`));
  section("往来最多的人", Object.entries(digest.contacts).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([name, n]) => `${name}（${n} 条）`));
  section("统计显示的行为倾向", digest.skills.map(s => s.text));
  if (digest.evolvedSkills?.length) section("上次提炼的手段（可修订）", digest.evolvedSkills.map(s => `${s.situation} → ${s.tactic}`));
  return lines.join("\n");
}

/** 进化记录保留条数。 */
export const EVOLUTION_LOG_LIMIT = 10;

/** 智能体详情页「成长轨迹」的视图：作者看得懂的几块，不把原始摘要甩给前端。 */
export interface AgentJourneyView {
  readonly runs: number;
  readonly activeRuns: number;
  /** llm = 大模型提炼；rule = 还没进化过，先给统计出来的倾向；none = 没有。 */
  readonly skillSource: "llm" | "rule" | "none";
  readonly skills: ReadonlyArray<{ readonly situation: string; readonly tactic: string; readonly evidence: string }>;
  readonly fails: readonly string[];
  readonly facts: readonly string[];
  readonly experiences: readonly string[];
  readonly relations: readonly string[];
  readonly evolutions: ReadonlyArray<{ readonly at: string; readonly runs: number; readonly changes: string }>;
  readonly updatedAt: string;
}

export function agentJourney(digest: AgentMemoryDigest | null): AgentJourneyView | null {
  if (!digest || digest.stats.runs === 0) return null;
  const evolved = digest.evolvedSkills ?? [];
  const skills = evolved.length
    ? evolved
    : digest.skills.map(skill => ({ situation: "多场统计的倾向", tactic: skill.text, evidence: "" }));
  return {
    runs: digest.stats.runs,
    activeRuns: digest.stats.activeRuns,
    skillSource: evolved.length ? "llm" : digest.skills.length ? "rule" : "none",
    skills,
    fails: digest.fails.slice(-6).map(line => line.text),
    facts: digest.facts.slice(-6).map(line => line.text),
    experiences: digest.experiences.slice(-6).map(line => line.text),
    relations: digest.relations.slice(-4).map(line => line.text),
    // 进化记录字段之前进化过的卡只有 lastEvolution：至少把那一次显示出来。
    evolutions: (digest.evolutionLog?.length ? [...digest.evolutionLog].reverse()
      : digest.lastEvolution ? [{ ...digest.lastEvolution, runs: digest.evolvedAtRuns ?? digest.stats.runs }] : [])
      .map(entry => ({ at: entry.at, runs: entry.runs, changes: entry.changes })),
    updatedAt: digest.updatedAt,
  };
}
