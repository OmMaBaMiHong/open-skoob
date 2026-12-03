import { z } from "zod";
import { freezeAgentExperiences } from "./experience.js";
import type { SoulSubjectRef } from "@skoob/engine-contracts";
import type { MemoryScope } from "@skoob/memory/contracts";
import type { AgentMemoryStore } from "@skoob/memory/storage/agent-memory-store";

/**
 * Layer 2 Living Soul State (2026-12-01 Dual-Track Architecture):
 * - Event-driven Emotion State with exact half-life decay: baseline + (v - baseline) * exp(-ln(2) * dt / h)
 * - Cursor-fenced incremental Dreaming consolidation (prevents self-feeding loops; never mutates Layer 1 IP Canon)
 * - Non-blocking advisory OOC signal (never blocks or cancels execution)
 */

export const SoulEmotionEventKindSchema = z.enum([
  "praise",
  "critique",
  "collaboration",
  "conflict",
  "trust",
  "milestone",
]);
export type SoulEmotionEventKind = z.infer<typeof SoulEmotionEventKindSchema>;

export const SoulEmotionStateSchema = z.object({
  valence: z.number().min(-1).max(1),
  arousal: z.number().min(0).max(1),
  affinity: z.number().min(-1).max(1),
  baselineValence: z.number().min(-1).max(1).default(0.1),
  baselineArousal: z.number().min(0).max(1).default(0.35),
  halfLifeHours: z.number().positive().default(24),
  updatedAt: z.string(),
  lastEvent: SoulEmotionEventKindSchema.optional(),
}).strict();
export type SoulEmotionState = z.infer<typeof SoulEmotionStateSchema>;

export const SoulDreamingStateSchema = z.object({
  lastConsolidatedAt: z.string(),
  consumedRevisionIds: z.array(z.string()),
  consolidatedCount: z.number().int().nonnegative(),
  summary: z.string().max(1500),
}).strict();
export type SoulDreamingState = z.infer<typeof SoulDreamingStateSchema>;

export const SOUL_DREAM_HEADING = "活体记忆巩固摘要（增量沉淀，不覆盖原著正史）：";

/** Older frozen prompts did not identify which scope supplied this suffix. */
export function withoutUnscopedDream(text: string): string {
  const start = text.indexOf(SOUL_DREAM_HEADING + "\n");
  return start === -1 ? text : text.slice(0, start).trimEnd();
}

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

export function defaultSoulEmotion(now = new Date()): SoulEmotionState {
  return {
    valence: 0.1,
    arousal: 0.35,
    affinity: 0.1,
    baselineValence: 0.1,
    baselineArousal: 0.35,
    halfLifeHours: 24,
    updatedAt: now.toISOString(),
  };
}

/** Exact half-life exponential decay toward baseline: v(t) = b + (v0 - b) * 2^(-dt / h). */
export function decaySoulEmotion(state: SoulEmotionState, now = new Date()): SoulEmotionState {
  const prevMs = Date.parse(state.updatedAt);
  const nowMs = now.getTime();
  if (!Number.isFinite(prevMs) || nowMs <= prevMs) return state;
  const elapsedHours = (nowMs - prevMs) / 3_600_000;
  const factor = Math.exp(-Math.LN2 * elapsedHours / Math.max(state.halfLifeHours, 0.25));
  return {
    ...state,
    valence: clamp(Number((state.baselineValence + (state.valence - state.baselineValence) * factor).toFixed(4)), -1, 1),
    arousal: clamp(Number((state.baselineArousal + (state.arousal - state.baselineArousal) * factor).toFixed(4)), 0, 1),
    // Affinity decays much more slowly (4x half-life) to preserve long-term relationship continuity.
    affinity: clamp(Number((state.affinity * Math.exp(-Math.LN2 * elapsedHours / Math.max(state.halfLifeHours * 4, 1))).toFixed(4)), -1, 1),
    updatedAt: now.toISOString(),
  };
}

const EVENT_DELTAS: Record<SoulEmotionEventKind, { dv: number; da: number; df: number }> = {
  praise: { dv: 0.22, da: 0.12, df: 0.12 },
  critique: { dv: -0.18, da: 0.15, df: -0.05 },
  collaboration: { dv: 0.1, da: 0.08, df: 0.06 },
  conflict: { dv: -0.25, da: 0.25, df: -0.12 },
  trust: { dv: 0.18, da: 0.05, df: 0.18 },
  milestone: { dv: 0.28, da: 0.18, df: 0.1 },
};

export function applyEmotionEvent(
  rawState: unknown,
  event: SoulEmotionEventKind,
  now = new Date(),
): SoulEmotionState {
  const parsed = SoulEmotionStateSchema.safeParse(rawState);
  const decayed = decaySoulEmotion(parsed.success ? parsed.data : defaultSoulEmotion(now), now);
  const delta = EVENT_DELTAS[event];
  return {
    ...decayed,
    valence: clamp(Number((decayed.valence + delta.dv).toFixed(4)), -1, 1),
    arousal: clamp(Number((decayed.arousal + delta.da).toFixed(4)), 0, 1),
    affinity: clamp(Number((decayed.affinity + delta.df).toFixed(4)), -1, 1),
    updatedAt: now.toISOString(),
    lastEvent: event,
  };
}

export function renderSoulEmotionCue(rawState: unknown, now = new Date()): string {
  const parsed = SoulEmotionStateSchema.safeParse(rawState);
  if (!parsed.success) return "";
  const state = decaySoulEmotion(parsed.data, now);
  const mood = state.valence >= 0.35 ? "积极投入"
    : state.valence <= -0.25 ? "克制警惕"
    : "平和专注";
  const energy = state.arousal >= 0.65 ? "高昂" : state.arousal <= 0.25 ? "沉静" : "稳定";
  const rapport = state.affinity >= 0.35 ? "熟络信任" : state.affinity <= -0.2 ? "保持距离" : "礼貌协作";
  return `当前表达状态（仅作语气参考，不构成硬性约束）：心境=${mood}（效价 ${state.valence.toFixed(2)}），能量=${energy}（唤醒度 ${state.arousal.toFixed(2)}），熟络度=${rapport}（亲和度 ${state.affinity.toFixed(2)}）。`;
}

/**
 * Cursor-fenced incremental Dreaming consolidation:
 * Consumes ONLY unconsumed experience revisions in `scope` and distills concise thematic highlights
 * into the authorized experience scope’s summary. Never writes back into Layer 1 IP Canon (`agent` table) and never
 * re-ingests its own consolidation summary (preventing self-feeding loops).
 */
export async function consolidateLivingSoulDream(
  memory: AgentMemoryStore,
  scope: MemoryScope,
  subject: SoulSubjectRef,
  previousRaw: unknown,
  now = new Date(),
): Promise<SoulDreamingState | null> {
  const parsed = SoulDreamingStateSchema.safeParse(previousRaw);
  const prev = parsed.success ? parsed.data
    : { lastConsolidatedAt: now.toISOString(), consumedRevisionIds: [], consolidatedCount: 0, summary: "" };
  const consumed = new Set(prev.consumedRevisionIds);
  const frozen = await freezeAgentExperiences(memory, scope, subject);
  const pending = frozen.entries.filter(entry => !consumed.has(entry.revisionId)).slice(0, 10);
  if (!pending.length) return null;
  const details = await memory.readDetails(frozen, pending.map(entry => entry.revisionId), { limit: 400 });
  if (!details.length) return null;

  const freshBullets = details.map(detail => {
    const rawLines = detail.content.split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
    const bodyLines = rawLines[0]?.startsWith("原Agent ") ? rawLines.slice(1) : rawLines;
    const excerpt = (bodyLines.length ? bodyLines : rawLines).slice(0, 2).join(" ");
    return `- ${excerpt.slice(0, 140)}`;
  });
  const priorLines = prev.summary ? prev.summary.split(/\r?\n/u).filter(Boolean) : [];
  const lines = [...priorLines, ...freshBullets].slice(-12);
  while (lines.join("\n").length > 1500) lines.shift();
  for (const detail of details) consumed.add(detail.revisionId);

  return {
    lastConsolidatedAt: now.toISOString(),
    consumedRevisionIds: [...consumed],
    consolidatedCount: prev.consolidatedCount + details.length,
    summary: lines.join("\n"),
  };
}

/** Non-blocking advisory OOC check against protected character anchors (never blocks or cancels a turn). */
export function evaluateOocSignal(
  reply: string,
  anchors: { readonly name?: string; readonly persona?: string },
): { readonly inCharacter: boolean; readonly advisory?: string } {
  const trimmed = reply.trim();
  if (!trimmed) return { inCharacter: true };
  if (/作为一个?(?:大型)?(?:语言模型|AI\s*助手|人工智能)/u.test(trimmed)) {
    return {
      inCharacter: false,
      advisory: `回复出现了脱离「${anchors.name || "角色"}」身份的 AI 助手自称，建议后续保持角色第一人称视角。`,
    };
  }
  return { inCharacter: true };
}
