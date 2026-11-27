/**
 * 群聊调度 —— 这句话该由谁接。
 *
 * ⚠️ 只用于**用户自建的群/私聊**。仿真自动建的群里谁参与本轮是 wonderwall
 * 推演决定的，前端/后端都不该插手。
 *
 * 规则朴素但有理由：
 *   1. 被 @ 的必接 —— 点名了不吭声是最伤沉浸感的；
 *   2. 私聊只有一个人 —— 不需要挑；
 *   3. 其余按「剧情权重 + 最近说得少 + 被提到名字」排序，取前 N；
 *   4. 刚说过的压一压 —— 否则主角一个人把群聊刷满，配角永远不出场。
 *
 * 纯函数，单测直接覆盖。
 */
import type { CastMember } from "./cast.js";

export interface DispatchInput {
  readonly cast: ReadonlyArray<CastMember>;
  /** 导演这句话。 */
  readonly content: string;
  /** 被 @ 到的名字（前端解析好传进来）。 */
  readonly mentions: ReadonlyArray<string>;
  /** 群里最近的发言人（新→旧），用来做冷却。 */
  readonly recentSpeakers: ReadonlyArray<string>;
  /** 一次最多几个人接话。 */
  readonly max?: number;
}

export interface DispatchPick {
  readonly uid?: string;
  readonly name: string;
  readonly score: number;
  readonly reason: string;
}

const DEFAULT_MAX = 2;
/** 冷却窗口：最近这么多条里说过话就要扣分。 */
const COOLDOWN_WINDOW = 4;

function shortName(n: string): string {
  return (n.split(/[:：]/)[0] ?? n).trim();
}

export function selectRepliers(input: DispatchInput): ReadonlyArray<DispatchPick> {
  const { cast, content, mentions, recentSpeakers } = input;
  if (cast.length === 0) return [];
  const max = Math.max(1, input.max ?? DEFAULT_MAX);

  // 私聊：对面就一个人，没什么可挑的。
  if (cast.length === 1) {
    return [{ name: cast[0]!.name, ...(cast[0]!.uid ? { uid: cast[0]!.uid } : {}), score: 100, reason: "私聊" }];
  }

  const mentioned = new Set(mentions.flatMap((m) => [m, shortName(m)]));
  const picks: DispatchPick[] = [];
  const rest: DispatchPick[] = [];
  const window = recentSpeakers.slice(0, COOLDOWN_WINDOW);

  for (const member of cast) {
    const short = shortName(member.name);

    // 1. 点名的必接，且不占 max 名额之外的排序——直接进结果。
    if ((member.uid && mentioned.has(member.uid)) || mentioned.has(member.name) || mentioned.has(short)) {
      picks.push({ name: member.name, ...(member.uid ? { uid: member.uid } : {}), score: 1000, reason: "被点名" });
      continue;
    }

    const reasons: string[] = [];
    // 2. 剧情权重打底（主角比路人更该开口）。
    let score = member.plotWeight;

    // 3. 话里提到了他的名字（没打 @ 但说到了）。
    // 加权要压得过权重差：剧情权重是 10-100，说到名字比「他是主角」更该接话，
    // 否则「陈九你怎么看」永远是主角在答。
    if (short.length >= 2 && content.includes(short)) {
      score += 120;
      reasons.push("话里提到他");
    }

    // 4. 冷却：越近说过扣得越狠。
    const idx = window.findIndex((s) => s === member.uid || s === member.name || shortName(s) === short);
    if (idx >= 0) {
      score -= (COOLDOWN_WINDOW - idx) * 25;
      reasons.push("刚说过");
    }

    rest.push({
      name: member.name, ...(member.uid ? { uid: member.uid } : {}),
      score,
      reason: reasons.join("、") || "剧情权重",
    });
  }

  // 点名的全上；剩下的名额按分数补齐。
  const remaining = Math.max(0, max - picks.length);
  rest.sort((a, b) => b.score - a.score);
  return [...picks, ...rest.slice(0, remaining)];
}
