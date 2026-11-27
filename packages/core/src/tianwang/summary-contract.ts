import { z } from "zod";

// Known equivalent representations only; preserve every list item and its order.
const text = z.union([z.string(), z.array(z.string())]).nullish().transform(value => value == null ? "" : typeof value === "string" ? value : value.join("\n"));
const requiredText = text.refine(value => value.trim().length > 0, "内容不能为空");
export const CycleBriefSchema = z.object({
  title: requiredText, summary: requiredText, goal: text.default(""),
  coreConflict: text.default(""), startState: text.default(""), endState: text.default(""),
  escalations: text.default(""), midpointReversal: text.default(""), climax: text.default(""),
  settlement: text.default(""), nextHook: text.default(""),
}).passthrough();
export const VolumeBriefSchema = z.object({
  title: requiredText, goal: text.default(""), stageGoal: text.default(""), coreConflict: text.default(""),
  startState: text.default(""), endState: text.default(""), turningPoint: text.default(""), remainingGoal: text.default(""),
  volume: z.object({ name: requiredText, region: text.default(""), factions: text.default(""), constraints: text.default("") }).passthrough(),
}).passthrough();
