/**
 * 仿真结果处理器：所有仿真节点（大纲前 / 卷前 / 世界观后 / 章前预演 / 聊天仿真工具）
 * 收集到的对话统一经此提炼成「推演精华」再交给下游提示词。
 *
 * 为什么需要统一出口（2026-09-24）：线上大纲前仿真 48 轮产出 11.8–16.5 万字对话，
 * 卷前 24 轮 14.6 万字。此前各节点各自处理——卷前原样全塞把规划师撑爆上下文，
 * 大纲前只取前 12 条 × 90 字（16 万字里只用了 1 千字），伏笔提取只看前 24 条。
 *
 * 处理方式：分批（按轮次顺序装箱，发言不拆开、不截断）→ 逐批提炼（并行，结构化、带轮次）
 * → 合并（按时间顺序去重、保留因果；按输入大小再分层合并）。条目数仅在提示中建议，
 * 模型返回的有效内容完整接收。失败批次只记日志，原始发言仍由仿真轨迹保存。
 */
import { withLlmCallScope } from "../llm/call-log.js";
import { withMechanicalThinkingPolicy } from "../llm/thinking-policy.js";

export interface SimulationUtterance {
  readonly round?: number | string | null;
  readonly agent: string;
  readonly content: string;
}

export function speechesFromActions(actions: ReadonlyArray<Record<string, unknown>> = []): SimulationUtterance[] {
  return actions.flatMap(action => {
    if (!action || String(action.action_type ?? "") === "do_nothing") return [];
    const content = String((action.action_args as Record<string, unknown> | undefined)?.content ?? "").trim();
    return content ? [{ round: String(action.round ?? "?"), agent: String(action.agent_name ?? action.agent_id ?? "?"), content }] : [];
  });
}

export interface SimulationDigestLlm {
  chatJson(
    messages: Array<{ role: "system" | "user"; content: string }>,
    options?: { temperature?: number; signal?: AbortSignal },
  ): Promise<Record<string, unknown>>;
}

export interface DigestItem { readonly round: string; readonly text: string }
export interface DigestQuote { readonly round: string; readonly agent: string; readonly text: string }

export interface DigestItems {
  readonly events: ReadonlyArray<DigestItem>;
  readonly relationships: ReadonlyArray<DigestItem>;
  readonly factions: ReadonlyArray<DigestItem>;
  readonly conflicts: ReadonlyArray<DigestItem>;
  readonly turningPoints: ReadonlyArray<DigestItem>;
  readonly foreshadows: ReadonlyArray<DigestItem>;
  readonly quotes: ReadonlyArray<DigestQuote>;
}

export interface SimulationDigest {
  /** 注入下游提示词的精华文本。 */
  readonly markdown: string;
  readonly items: DigestItems;
  readonly stats: {
    readonly utterances: number;
    readonly inputChars: number;
    readonly batches: number;
    readonly failedBatches: number;
    readonly reduceLevels: number;
    readonly outputChars: number;
    /** 仅空记录不调用模型；非空发言一律提炼。 */
    readonly passthrough: boolean;
  };
}

export interface SimulationDigestOptions {
  /** 节点名（调用日志 node = sim.digest.<stage>）。 */
  readonly stage: string;
  /** 精华标题，如「卷纲前推演（24 轮）」。 */
  readonly title: string;
  readonly llm: SimulationDigestLlm;
  readonly signal?: AbortSignal;
  /** 每批原文字数（默认 20000）。 */
  readonly batchChars?: number;
  /** 逐批提炼并发（默认 3）。 */
  readonly concurrency?: number;
}

/** 输入提示的建议条目数，不作为返回结果的裁剪或拒收条件。 */
const SUGGESTED_COUNTS = { events: 25, relationships: 12, factions: 10, conflicts: 10, turningPoints: 8, foreshadows: 12, quotes: 8 } as const;
const SECTION_TITLES: Record<keyof DigestItems, string> = {
  events: "关键事件", relationships: "人物关系变化", factions: "势力动向", conflicts: "冲突与升级",
  turningPoints: "转折点", foreshadows: "伏笔与悬念", quotes: "角色原话",
};

const MAP_SYSTEM = [
  "你是小说推演记录的提炼师。输入是多智能体仿真中各角色的真实发言，按轮次排列。",
  "任务：提炼对小说规划有用的精华，供规划师设计卷纲、章纲与正文场景。",
  "只提炼发言中实际出现的内容，不编造、不补全剧情；没有就返回空数组。",
  "每条要具体（写清谁、做了什么、导致什么），不要写「局势紧张」这类空话。只输出 JSON 对象。",
].join("\n");

function extractionContract(scope: string): string {
  return [
    `提炼${scope}，返回 JSON 对象，字段如下（每项 round 写轮次或轮次范围，如「3」「5-7」）：`,
    `- events：关键事件（谁做了什么、造成什么后果），最多 ${SUGGESTED_COUNTS.events} 条，按时间顺序；`,
    `- relationships：人物关系变化（谁与谁、从什么变成什么、因为什么），最多 ${SUGGESTED_COUNTS.relationships} 条；`,
    `- factions：势力动向（结盟、分裂、扩张、表态），最多 ${SUGGESTED_COUNTS.factions} 条；`,
    `- conflicts：冲突及其升级（对立双方、焦点、升级到什么程度），最多 ${SUGGESTED_COUNTS.conflicts} 条；`,
    `- turningPoints：转折点（局面因何而变），最多 ${SUGGESTED_COUNTS.turningPoints} 条；`,
    `- foreshadows：伏笔与悬念（尚未解决、后续可回收的线索），最多 ${SUGGESTED_COUNTS.foreshadows} 条；`,
    `- quotes：最能体现角色性格与声音的原话（原文照录，不改写），最多 ${SUGGESTED_COUNTS.quotes} 条，每项 {round, agent, text}。`,
    "除 quotes 外每项为 {round, text}。",
  ].join("\n");
}

function lineOf(u: SimulationUtterance): string {
  const round = u.round === undefined || u.round === null || u.round === "" ? "?" : String(u.round);
  return `[轮${round}] ${u.agent}: ${u.content}`;
}

/** 按顺序装箱：一条发言不拆开；单条超过批大小时独占一批。 */
export function packUtterances(utterances: ReadonlyArray<SimulationUtterance>, batchChars: number): string[][] {
  const batches: string[][] = [];
  let current: string[] = [];
  let size = 0;
  for (const u of utterances) {
    const line = lineOf(u);
    if (current.length > 0 && size + line.length > batchChars) {
      batches.push(current);
      current = [];
      size = 0;
    }
    current.push(line);
    size += line.length + 1;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : typeof value === "number" ? String(value) : "";
}

function items(value: unknown): DigestItem[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const record = entry as Record<string, unknown>;
    const body = text(record.text ?? record.summary ?? record.description);
    return body ? [{ round: text(record.round) || "?", text: body }] : [];
  });
}

function quotes(value: unknown): DigestQuote[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const record = entry as Record<string, unknown>;
    const body = text(record.text ?? record.quote);
    const agent = text(record.agent ?? record.speaker);
    return body && agent ? [{ round: text(record.round) || "?", agent, text: body }] : [];
  });
}

function normalize(raw: Record<string, unknown>): DigestItems {
  return {
    events: items(raw.events),
    relationships: items(raw.relationships),
    factions: items(raw.factions),
    conflicts: items(raw.conflicts),
    turningPoints: items(raw.turningPoints ?? raw.turning_points),
    foreshadows: items(raw.foreshadows),
    quotes: quotes(raw.quotes),
  };
}

const EMPTY: DigestItems = { events: [], relationships: [], factions: [], conflicts: [], turningPoints: [], foreshadows: [], quotes: [] };

async function mapWithConcurrency<T, R>(values: ReadonlyArray<T>, concurrency: number, fn: (value: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(values.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, values.length) }, async () => {
    while (next < values.length) {
      const index = next++;
      results[index] = await fn(values[index]!, index);
    }
  }));
  return results;
}

export function renderDigest(title: string, digest: DigestItems, note?: string): string {
  const lines = [`## ${title}`];
  if (note) lines.push(note);
  for (const key of Object.keys(SECTION_TITLES) as Array<keyof DigestItems>) {
    const entries = digest[key];
    if (entries.length === 0) continue;
    lines.push(`### ${SECTION_TITLES[key]}`);
    for (const entry of entries) {
      lines.push(key === "quotes"
        ? `- [轮${entry.round}] ${(entry as DigestQuote).agent}：「${entry.text}」`
        : `- [轮${entry.round}] ${entry.text}`);
    }
  }
  return lines.join("\n");
}

/** 把「- [轮N] 角色: 内容」格式的旧版全量对话文本解析回发言列表（兼容已保存的检查点）。 */
export function parseTranscript(transcript: string): SimulationUtterance[] {
  const out: SimulationUtterance[] = [];
  for (const line of transcript.split("\n")) {
    const match = /^-\s*\[轮([^\]]*)\]\s*([^:：]+)[:：]\s?(.*)$/u.exec(line.trim());
    if (match) out.push({ round: match[1]!.trim(), agent: match[2]!.trim(), content: match[3]!.trim() });
    else if (out.length > 0 && line.trim() && !/^#|^- 行为事件/u.test(line.trim())) {
      const last = out[out.length - 1]!;
      out[out.length - 1] = { ...last, content: `${last.content}\n${line.trim()}` };
    }
  }
  return out;
}

export async function digestSimulation(
  utterances: ReadonlyArray<SimulationUtterance>,
  options: SimulationDigestOptions,
): Promise<SimulationDigest> {
  const valid = utterances.filter((u) => u.content.trim());
  const inputChars = valid.reduce((sum, u) => sum + lineOf(u).length + 1, 0);
  if (valid.length === 0) {
    return { markdown: "", items: EMPTY, stats: { utterances: 0, inputChars: 0, batches: 0, failedBatches: 0, reduceLevels: 0, outputChars: 0, passthrough: true } };
  }
  const batchChars = options.batchChars ?? 20_000;
  const concurrency = Math.max(1, options.concurrency ?? 3);
  const batches = packUtterances(valid, batchChars);
  let failedBatches = 0;

  const digestNode = `sim.digest.${options.stage}`;
  const mapped = await withLlmCallScope({ node: digestNode }, () => withMechanicalThinkingPolicy(digestNode, () => mapWithConcurrency(batches, concurrency, async (batch, index) => {
    options.signal?.throwIfAborted();
    try {
      const messages = [
        { role: "system" as const, content: MAP_SYSTEM },
        { role: "user" as const, content: `${extractionContract(`第 ${index + 1}/${batches.length} 批发言（${batch.length} 条）`)}\n\n发言：\n${batch.join("\n")}` },
      ];
      // 一次重试：偶发的空响应/坏 JSON 不该让整批退回原文。
      const raw = await options.llm.chatJson(messages, { temperature: 0.2, signal: options.signal })
        .catch((error: unknown) => {
          options.signal?.throwIfAborted();
          if (error instanceof Error && error.name === "AbortError") throw error;
          console.warn(`[sim-digest] ${options.stage} batch ${index + 1} retrying: ${error instanceof Error ? error.message : String(error)}`);
          return options.llm.chatJson(messages, { temperature: 0.3, signal: options.signal });
        });
      return normalize(raw);
    } catch (error) {
      options.signal?.throwIfAborted();
      if (error instanceof Error && error.name === "AbortError") throw error;
      console.warn(`[sim-digest] ${options.stage} batch ${index + 1}/${batches.length} failed, omitting optional context: ${error instanceof Error ? error.message : String(error)}`);
      failedBatches += 1;
      return null;
    }
  })));

  let layer: DigestItems[] = mapped.filter((m): m is DigestItems => m !== null);
  let reduceLevels = 0;
  while (layer.length > 1) {
    reduceLevels += 1;
    // 每组按合并输入字数装箱，逐组合并，直到只剩一份。
    const groups: DigestItems[][] = [];
    let group: DigestItems[] = [];
    let size = 0;
    for (const part of layer) {
      const partSize = JSON.stringify(part).length;
      if (group.length > 0 && size + partSize > batchChars) { groups.push(group); group = []; size = 0; }
      group.push(part);
      size += partSize;
    }
    if (group.length > 0) groups.push(group);
    // 单组无法再合并（每份都超过批大小）时，按两两合并保证收敛。
    const effective = groups.length === layer.length ? layer.reduce<DigestItems[][]>((acc, part, i) => { if (i % 2 === 0) acc.push([part]); else acc[acc.length - 1]!.push(part); return acc; }, []) : groups;
    layer = await withLlmCallScope({ node: digestNode }, () => withMechanicalThinkingPolicy(digestNode, () => mapWithConcurrency(effective, 1, async (parts) => {
      if (parts.length === 1) return parts[0]!;
      options.signal?.throwIfAborted();
      // 按类别分别合并：整份一次合并的输出（约百条）实测超出模型输出上限、JSON 被截断
      // （诡异收藏家卷前仿真）；分类请求只处理一类，提示模型提炼但不裁剪返回。
      const keys = (Object.keys(SUGGESTED_COUNTS) as Array<keyof DigestItems>).filter((key) => parts.some((part) => part[key].length > 0));
      const merged = await mapWithConcurrency(keys, concurrency, async (key) => {
        const entries = parts.map((part) => part[key]);
        if (entries.filter((list) => list.length > 0).length <= 1) return [key, entries.flat()] as const;
        const messages = [
          { role: "system" as const, content: MAP_SYSTEM },
          { role: "user" as const, content: [
            `把以下多段按时间顺序排列的「${SECTION_TITLES[key]}」合并成一份，返回 JSON 对象 {"items": [...]}。`,
            key === "quotes" ? "每项 {round, agent, text}，text 为原话照录，挑最能体现角色性格与声音的。" : "每项 {round, text}；同一件事的前后发展合成一条并写清因果，round 可写范围如「3-7」。",
            `按时间顺序；去掉重复；只用给出的内容，不编造；最多 ${SUGGESTED_COUNTS[key]} 条，优先保留对后续剧情影响最大的。`,
            "",
            ...entries.map((list, i) => `### 第 ${i + 1} 段\n${JSON.stringify(list)}`),
          ].join("\n") },
        ];
        try {
          const raw = await options.llm.chatJson(messages, { temperature: 0.2, signal: options.signal })
            .catch((error: unknown) => {
              options.signal?.throwIfAborted();
              if (error instanceof Error && error.name === "AbortError") throw error;
              console.warn(`[sim-digest] ${options.stage} merge ${key} retrying: ${error instanceof Error ? error.message : String(error)}`);
              return options.llm.chatJson(messages, { temperature: 0.3, signal: options.signal });
            });
          const list = key === "quotes" ? quotes(raw.items) : items(raw.items);
          if (list.length > 0) return [key, list] as const;
          throw new Error("empty merge result");
        } catch (error) {
          options.signal?.throwIfAborted();
          if (error instanceof Error && error.name === "AbortError") throw error;
          // 合并失败保留各批已接受的全部条目；下游按实际窗口整理输入。
          console.warn(`[sim-digest] ${options.stage} merge ${key} failed, concatenating: ${error instanceof Error ? error.message : String(error)}`);
          return [key, entries.flat()] as const;
        }
      });
      return { ...EMPTY, ...Object.fromEntries(merged) } as DigestItems;
    })));
  }

  const final = layer[0] ?? EMPTY;
  const note = `（共 ${valid.length} 条发言，分 ${batches.length} 批提炼）`;
  const markdown = Object.values(final).some(entries => entries.length) ? renderDigest(options.title, final, note) : "";
  return {
    markdown,
    items: final,
    stats: { utterances: valid.length, inputChars, batches: batches.length, failedBatches, reduceLevels, outputChars: markdown.length, passthrough: false },
  };
}
