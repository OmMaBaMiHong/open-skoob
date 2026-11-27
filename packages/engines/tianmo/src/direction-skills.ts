import { z } from "zod";
import type { CapabilitySkillManifest } from "@skoob/core";

export const TianmoDirectionSkillSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  body: z.string().min(1),
}).strict();
export type TianmoDirectionSkill = z.infer<typeof TianmoDirectionSkillSchema>;

export function resolveTianmoDirectionSkills(
  skills: ReadonlyArray<CapabilitySkillManifest>,
): ReadonlyArray<TianmoDirectionSkill> {
  return skills
    .filter((skill) => skill.sessionKinds.some((kind) => kind.trim().toLowerCase() === "tianmo"))
    .map((skill) => TianmoDirectionSkillSchema.parse({
      id: skill.id,
      name: skill.name,
      body: skill.body.trim(),
    }))
    .sort((left, right) => left.id.localeCompare(right.id));
}
