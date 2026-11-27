/**
 * 剧场导演协调者 —— 「让他们自己演一段」。
 *
 * 借鉴 OpenMausBot 的目标模式（server/group-goal-run.ts），按小说剧场改造：
 *
 *   - **协调者不上台**：每一拍之前，协调者看在场角色和刚才的对话，决定
 *     「下一个谁说、给他一句私下提示、这段戏要不要收」，输出一段私有控制信号
 *     `<scene>{"status","next","cue","reason"}</scene>`。信号不进群聊记录。
 *   - **解析不了就安全停**：控制信号坏了不猜，停下来交回给人。
 *   - **有上限**：一段最多 MAX_SCENE_TURNS 拍（奇数，最后一拍之后不再续），
 *     且同一个角色不连着说两拍。
 *   - **防失控**（room-post-budget 的剧场版）：台词和最近几句高度相似就停
 *     （开始车轱辘话了），交回给人。
 */
import { chatCompletion, textSimilarity, type LLMClient } from "@skoob/core";
import { pickCast, type CastMember } from "./cast.js";
import type { HistoryLine } from "./chat.js";

/** 一段戏最多几拍。取奇数：协调者最后一次判断之后最多再演一拍就收。 */
export const MAX_SCENE_TURNS = 9;
export const DEFAULT_SCENE_TURNS = 5;
/** 与最近几句的相似度超过它，就算在重复。 */
export const REPEAT_SIMILARITY = 0.6;
const REPEAT_WINDOW = 6;

export type SceneStatus = "continue" | "completed" | "needs-input";

export interface SceneBeat {
  readonly status: SceneStatus;
  /** 下一个开口的角色（status=continue 时才有）。 */
  readonly next?: string;
  /** 给这位角色的私下提示（不进群聊记录）。 */
  readonly cue?: string;
  /** 为什么这么排 / 为什么收。收场时会作为场记留在群里。 */
  readonly reason: string;
}

/** 一段戏的拍数：默认 5，夹在 1..MAX 之间。 */
export function sceneTurns(requested: unknown): number {
  const n = typeof requested === "number" && Number.isFinite(requested) ? Math.floor(requested) : DEFAULT_SCENE_TURNS;
  return Math.min(MAX_SCENE_TURNS, Math.max(1, n));
}

/**
 * 解析协调者的控制信号。坏了返回 null —— 调用方据此**安全停**，不猜。
 * next 必须是在场的人；不在场的名字当作坏信号。
 */
export function parseSceneBeat(text: string, members: ReadonlyArray<string>): SceneBeat | null {
  const match = /<scene>([\s\S]*?)<\/scene>/u.exec(text);
  if (!match) return null;
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(match[1]!.trim()) as Record<string, unknown>;
  } catch {
    return null;
  }
  const status = raw.status;
  if (status !== "continue" && status !== "completed" && status !== "needs-input") return null;
  const reason = typeof raw.reason === "string" ? raw.reason.trim() : "";
  if (status !== "continue") return { status, reason };
  const next = typeof raw.next === "string" ? raw.next.trim() : "";
  const matches = [...new Set(members.filter(m => m === next))];
  const shortMatches = [...new Set(members.filter(m => shortName(m) === shortName(next)))];
  const hit = matches.length === 1 ? matches[0] : shortMatches.length === 1 ? shortMatches[0] : undefined;
  if (!hit) return null;
  const cue = typeof raw.cue === "string" ? raw.cue.trim().slice(0, 200) : "";
  return { status, next: hit, ...(cue ? { cue } : {}), reason };
}

/**
 * 防失控：这一拍能不能演。
 * 返回 null = 可以；否则返回停下来的原因（作为场记留在群里）。
 */
export function sceneGuard(input: {
  readonly next: string;
  readonly lastSpeaker: string | null;
}): string | null {
  if (input.lastSpeaker && input.next === input.lastSpeaker) return "协调者想让同一个人连着说，先停一下";
  return null;
}

/** 刚出的这句台词是不是在重复最近的话。 */
export function isRepeating(content: string, recent: ReadonlyArray<HistoryLine>): boolean {
  return recent.slice(-REPEAT_WINDOW).some((line) => textSimilarity(content, line.content) >= REPEAT_SIMILARITY);
}

function shortName(n: string): string {
  return (n.split(/[:：]/)[0] ?? n).trim();
}

function coordinatorPrompt(input: {
  readonly groupName: string;
  readonly cast: ReadonlyArray<CastMember>;
  readonly history: ReadonlyArray<HistoryLine>;
  readonly turn: number;
  readonly maxTurns: number;
  readonly goal: string;
}): string {
  const roster = input.cast.map((c) => {
    const brief = [c.persona, c.goal ? `目标：${c.goal}` : "", c.conflict ? `冲突：${c.conflict}` : ""]
      .filter(Boolean).join("；").slice(0, 160);
    return `- ${c.name}${c.uid ? `（ID：${c.uid}）` : ""}${c.avatar ? "（用户本人的化身）" : ""}${brief ? `：${brief}` : ""}`;
  }).join("\n");
  const history = input.history.length
    ? input.history.slice(-16).map((m) => `${m.kind === "user" ? "导演" : m.senderName}：${m.content}`).join("\n")
    : "（还没人说话）";
  return [
    `你是小说剧场的场记（导演协调者），正在调度群聊「${input.groupName}」里的一段戏。你不上台说话。`,
    "",
    "在场角色：",
    roster,
    "",
    input.goal ? `这段戏要演到：${input.goal}` : "这段戏没有指定目标：让冲突自然推进，有了一个小转折就可以收。",
    "",
    "刚才的对话：",
    history,
    "",
    `现在是第 ${input.turn} 拍，最多 ${input.maxTurns} 拍。决定下一拍：`,
    "- continue：指定下一个开口的角色（next使用在场角色的ID；没有ID才用原名，不能是刚说完的那个人），并给他一句私下提示（cue，一句话，告诉他这一拍要推进什么）；",
    "- completed：这段戏已经演到位了，收；",
    "- needs-input：剧情需要导演（用户）拍板才能往下走，停下来问人。",
    "",
    "只输出一段控制信号，不要别的文字：",
    '<scene>{"status":"continue","next":"角色ID","cue":"这一拍要推进什么","reason":"为什么让他说"}</scene>',
  ].join("\n");
}

/** 问协调者下一拍。模型调用失败或信号解析不了都返回 null（调用方安全停）。 */
export async function decideNextBeat(
  deps: { readonly client: LLMClient; readonly model: string; readonly signal?: AbortSignal },
  input: Parameters<typeof coordinatorPrompt>[0],
): Promise<SceneBeat | null> {
  deps.signal?.throwIfAborted();
  try {
    const res = await chatCompletion(deps.client, deps.model, [
      { role: "system", content: "你是小说剧场的场记，只输出 <scene> 控制信号。" },
      { role: "user", content: coordinatorPrompt(input) },
    ], { temperature: 0.4, ...(deps.signal ? { signal: deps.signal } : {}) });
    const beat = parseSceneBeat(res.content ?? "", input.cast.flatMap(c => [c.uid || c.name, c.name]));
    if (!beat || beat.status !== "continue") return beat;
    const member = pickCast(input.cast, [beat.next!])[0];
    return member ? { ...beat, next: member.uid || member.name } : null;
  } catch (error) {
    deps.signal?.throwIfAborted();
    console.warn(`[theater] 场记没能排下一拍：${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}
