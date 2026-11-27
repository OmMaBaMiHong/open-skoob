import { z } from "zod";

/** Optional annotations on the existing action, never a new simulation action or gate. */
export const SimulationPerformanceSchema = z.object({
  scene: z.object({ time: z.string().optional(), location: z.string().optional(),
    interiorExterior: z.enum(["INT", "EXT", "INT_EXT"]).optional() }).optional(),
  purpose: z.string().optional(),
  beats: z.array(z.object({ kind: z.enum(["action", "dialogue"]), text: z.string() })).optional(),
}).describe("本次发言的剧本素材。只记录已有场景和角色实际表达的动作、对白与当拍目的；未知字段省略，不改变平台操作。");

export interface SimulationMaterial {
  readonly schemaVersion: 1;
  readonly scene: { readonly time?: string; readonly location?: string; readonly interiorExterior?: "INT" | "EXT" | "INT_EXT" };
  readonly character: { readonly uid?: string; readonly name?: string; readonly targets?: readonly string[] };
  readonly beats: readonly { readonly kind: "action" | "dialogue"; readonly text: string }[];
  readonly purpose?: string;
  readonly source: {
    readonly bookId?: string; readonly graphId?: string; readonly chapter?: number; readonly stage?: string;
    readonly runId?: string; readonly round?: number; readonly platform?: string; readonly actionType?: string;
    readonly messageId?: number; readonly sequence?: number; readonly postId?: number; readonly replyToPostId?: number;
    /** Real recording time, never a substitute for scene.time. */
    readonly recordedAt?: string;
  };
}
export interface SimulationMaterialContext {
  readonly scene?: SimulationMaterial["scene"];
  readonly character?: SimulationMaterial["character"];
  readonly source?: SimulationMaterial["source"];
  readonly dialogue?: string;
  readonly purpose?: string;
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value === "string") { try { return record(JSON.parse(value)); } catch { return {}; } }
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function text(value: unknown): string | undefined { return typeof value === "string" && value.trim() ? value : undefined; }

/** One forgiving read/write adapter for new turns, saved JSON and old chat/graph records. No inference or I/O. */
export function normalizeSimulationMaterial(value: unknown, context: SimulationMaterialContext = {}): SimulationMaterial {
  const raw = record(value), scene = { ...record(raw.scene), ...context.scene };
  const character = { ...record(raw.character), ...context.character }, source = { ...record(raw.source), ...context.source };
  const beats: Array<{ kind: "action" | "dialogue"; text: string }> = [];
  for (const item of Array.isArray(raw.beats) ? raw.beats : []) {
    const beat = record(item);
    if ((beat.kind === "action" || beat.kind === "dialogue") && text(beat.text)) beats.push({ kind: beat.kind, text: beat.text as string });
  }
  const dialogue = text(context.dialogue);
  // Original speech stays available even if annotations are absent, malformed or incomplete.
  if (dialogue && !beats.some(beat => beat.kind === "dialogue" && beat.text === dialogue)) beats.push({ kind: "dialogue", text: dialogue });
  const provenance: Record<string, string | number> = {};
  for (const key of ["bookId", "graphId", "stage", "runId", "platform", "actionType", "recordedAt"] as const) {
    const item = text(source[key]); if (item !== undefined) provenance[key] = item;
  }
  for (const key of ["chapter", "round", "messageId", "sequence", "postId", "replyToPostId"] as const) {
    const item = source[key]; if (typeof item === "number" && Number.isSafeInteger(item) && item >= 0) provenance[key] = item;
  }
  const purpose = text(context.purpose) ?? text(raw.purpose);
  return {
    schemaVersion: 1,
    scene: { ...(text(scene.time) ? { time: scene.time as string } : {}), ...(text(scene.location) ? { location: scene.location as string } : {}),
      ...(["INT", "EXT", "INT_EXT"].includes(String(scene.interiorExterior)) ? { interiorExterior: scene.interiorExterior as "INT" | "EXT" | "INT_EXT" } : {}) },
    character: { ...(text(character.uid) ? { uid: character.uid as string } : {}), ...(text(character.name) ? { name: character.name as string } : {}),
      ...(Array.isArray(character.targets) ? { targets: character.targets.filter((item): item is string => !!text(item)) } : {}) },
    beats, ...(purpose ? { purpose } : {}), source: provenance,
  };
}
