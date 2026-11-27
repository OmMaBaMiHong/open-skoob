import { z } from "zod";
import { DEFAULT_PERSONA_SEQUENCE, type PersonaEvolution } from "./persona-profile.js";

export const SoulSubjectRefSchema = z.object({
  namespace: z.enum(["agent", "user_assistant"]), uid: z.string().min(1),
}).strict();
export interface SoulSubjectRef { namespace: "agent" | "user_assistant"; uid: string }

const stage = <T extends 1 | 2 | 3 | 4>(value: T) => z.object({
  stage: z.literal(value), label: z.string().min(1), capability: z.string(), growthStrategy: z.string(),
}).strict();
export const SoulSequenceSchema = z.object({
  id: z.string().min(1), name: z.string().min(1), version: z.number().int().positive(),
  stages: z.tuple([stage(1), stage(2), stage(3), stage(4)]),
  persona: z.string().default("保留原主体的性格、动机和表达方式；根据真实材料工作，接受有依据的反馈。"),
  goal: z.string().default("围绕明确目标执行工作，保留来源和已完成产物，并在后续任务运用已有经验。"),
}).strict();
export type SoulSequence = z.infer<typeof SoulSequenceSchema>;
export const DEFAULT_SOUL_SEQUENCE = SoulSequenceSchema.parse(DEFAULT_PERSONA_SEQUENCE);
export const SoulSequenceConfigSchema = z.object({ sequences: z.array(SoulSequenceSchema) }).strict();

/** Readiness comes from installed host services; a persona or Skill cannot attest to its own runtime. */
export interface SoulRuntimeEvidence {
  engine: "pi" | "dsh";
  scheduler: "super-agent" | "pi-worker";
  host: string;
  tools: readonly string[];
  durableTasks: boolean;
  feedback: boolean;
}
export interface SoulSubject {
  id: string; ownerId: string; subject: SoulSubjectRef; name: string;
  sequenceId: string; sequenceVersion: number; stage: 1 | 2 | 3 | 4 | null;
  botStatus: "candidate" | "ready"; enabled: boolean; revision: number;
  memoryRevision: string; configuration: SoulConfiguration;
}
export interface SoulConfiguration {
  sequence: SoulSequence;
  selection: { id: string; version?: number };
  identity: { name: string; persona: string; goal: string; profile: Readonly<Record<string, unknown>> };
  runtime: SoulRuntimeEvidence;
  stage: SoulSubject["stage"]; botStatus: SoulSubject["botStatus"]; missing: string[];
  /** Original 1–3 capability growth remains visible even when the installed host is Bot-ready. */
  capabilityEvolution?: PersonaEvolution;
  promotion?: SoulPromotion;
}

export const SOUL_AUTOMATIC_BOT_WEIGHT = 90;
export interface SoulPromotion {
  source: "plot_weight" | "builtin_expert" | "manual" | "previous" | "evidence";
  plotWeight?: number;
  sourceRevision?: string;
  previousGrant?: true;
  manualGrant?: { actorId: string; grantedAt: string };
}
export function soulIsRunnable(subject: Pick<SoulSubject, "stage" | "botStatus" | "enabled">): boolean {
  return subject.stage === 4 && subject.botStatus === "ready" && subject.enabled;
}

export const SoulPreferencesSchema = z.object({
  /** 主体 uid 为稳定标识（如 agent uid）；历史数字行号仍接受。 */
  defaultSubjectId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$/).nullable(),
  enabledSubjectIds: z.array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$/)),
}).strict();
export interface SoulPreferences { defaultSubjectId: string | null; enabledSubjectIds: string[] }
export interface SoulBotOption {
  id: string; name: string; subject: SoulSubjectRef;
  sequenceId: string; sequenceVersion: number; sequenceName: string; stageLabel: string; enabled: boolean;
  /** 下拉分组标签（小说智能体为书名；官方预装不分组）。 */
  group?: string;
  /** 小说智能体的懒装配材料；官方预装与已装配主体无此字段。 */
  template?: { persona: string; kind: "role" | "setting"; bio: string };
  promotion?: SoulPromotion;
  stage?: SoulSubject["stage"];
}
/** 全量可选目录（官方 + 用户全部小说智能体）；`bots` 仍为已装配就绪的短列表。 */
export interface SoulPreferencesView { preferences: SoulPreferences; bots: SoulBotOption[]; catalog?: SoulBotOption[]; revision?: number }

/** Permissions follow the original novel bindings for every Bot, including personal assistants. */
export interface SoulBookBindingsView {
  subjectId: string;
  books: Array<{ bookId: string; title: string; bound: boolean }>;
  pastLives?: Array<{ bookId: string; title: string; impression: string }>;
}

/** A single accepted worker's frozen Bot context; it is a task checkpoint, not a memory authority. */
export interface PersonalSoulBinding {
  subjectId: string; subject: SoulSubjectRef; name: string; text: string; memoryRevision: string;
}
/** Host-only access used by the Harness settings panel and the existing Super-agent worker. */
export interface PersonalSoulProvider {
  preferences(): Promise<SoulPreferencesView & { revision: number }>;
  savePreferences(value: unknown): Promise<SoulPreferencesView & { revision: number }>;
  prepare(): Promise<PersonalSoulBinding | null>;
  retain(subjectId: string, task: { id: string; ticketId: string; title: string; report: string }): Promise<void>;
}
/** The coordinator supplies its existing profile directory and stable main-session identity. */
export interface PersonalSoulHost { directory: string; ownerId: string; inspect(): SoulRuntimeEvidence }
