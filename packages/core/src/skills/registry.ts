import { BUILTIN_CAPABILITY_SKILLS } from "./builtin.js";
import type {
  CapabilitySkillManifest,
  SkillRegistry,
  SkillResolutionInput,
  SkillResolutionResult,
} from "./types.js";

export interface CreateSkillRegistryOptions {
  readonly skills?: ReadonlyArray<CapabilitySkillManifest>;
  readonly loadSkill?: (skill: CapabilitySkillManifest) => Promise<CapabilitySkillManifest>;
}

export function skillReferenceId(skill: CapabilitySkillManifest): string {
  return skill.assetId ? `asset:${skill.assetId}` : skill.id;
}

export function createSkillRegistry(options: CreateSkillRegistryOptions = {}): SkillRegistry {
  const skills = dedupeSkills([
    ...(options.loadSkill ? [] : BUILTIN_CAPABILITY_SKILLS),
    ...(options.skills ?? []),
  ]);
  const byId = new Map(skills.map((skill) => [skill.id, skill]));
  for (const skill of skills) if (skill.assetId) byId.set(skillReferenceId(skill), skill);

  return {
    listSkills() {
      return skills;
    },
    getSkill(id: string) {
      return byId.get(normalizeSkillId(id));
    },
    async loadSkill(id: string) {
      const skill = byId.get(normalizeSkillId(id));
      return skill && options.loadSkill && skill.assetId ? options.loadSkill(skill) : skill;
    },
    resolveSkills(input: SkillResolutionInput) {
      const disabled = new Set(normalizeIdList(input.disabledSkills));
      const requested = normalizeIdList(input.requestedSkills);
      const candidates = normalizeIdList(input.candidateSkills);
      const missingSkillIds: string[] = [];
      const disabledSkillIds = [...disabled].filter((id) => byId.has(id));
      const used = new Map<string, CapabilitySkillManifest>();
      const forcedSkillIds: string[] = [];

      for (const id of requested) {
        const skill = byId.get(id);
        if (!skill) {
          missingSkillIds.push(id);
          continue;
        }
        if (disabled.has(id) || disabled.has(skill.id)) continue;
        used.set(skillReferenceId(skill), skill);
        forcedSkillIds.push(skillReferenceId(skill));
      }

      const autoSkillIds: string[] = [];
      for (const id of candidates) {
        const skill = byId.get(id);
        if (!skill || disabled.has(id) || disabled.has(skill.id) || used.has(skillReferenceId(skill))) continue;
        used.set(skillReferenceId(skill), skill);
        autoSkillIds.push(skillReferenceId(skill));
      }

      for (const skill of skills) {
        if (disabled.has(skill.id) || disabled.has(skillReferenceId(skill)) || used.has(skillReferenceId(skill))) continue;
        if (!matchesSkill(skill, input)) continue;
        used.set(skillReferenceId(skill), skill);
        autoSkillIds.push(skillReferenceId(skill));
      }

      return {
        usedSkills: [...used.values()],
        forcedSkillIds,
        autoSkillIds,
        missingSkillIds: dedupeStrings(missingSkillIds),
        disabledSkillIds,
        availableSkillIds: skills.map(skillReferenceId),
      } satisfies SkillResolutionResult;
    },
  };
}

function dedupeSkills(skills: ReadonlyArray<CapabilitySkillManifest>): CapabilitySkillManifest[] {
  const byId = new Map<string, CapabilitySkillManifest>();
  for (const skill of skills) {
    byId.set(normalizeSkillId(skillReferenceId(skill)), {
      ...skill,
      id: normalizeSkillId(skill.id),
    });
  }
  return [...byId.values()].sort((left, right) => left.id.localeCompare(right.id));
}

function normalizeIdList(values: ReadonlyArray<string> | undefined): string[] {
  return dedupeStrings((values ?? []).map(normalizeSkillId).filter(Boolean));
}

function normalizeSkillId(value: string): string {
  return value.trim().toLowerCase();
}

function dedupeStrings(values: ReadonlyArray<string>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

function matchesSkill(skill: CapabilitySkillManifest, input: SkillResolutionInput): boolean {
  const sessionKind = input.sessionKind?.trim().toLowerCase();
  if (sessionKind && skill.sessionKinds.some((kind) => kind.toLowerCase() === sessionKind)) {
    return true;
  }

  const instruction = input.instruction?.trim().toLowerCase();
  if (!instruction) return false;

  return skill.triggers.some((trigger) => {
    const normalized = trigger.trim().toLowerCase();
    return normalized.length > 0 && instruction.includes(normalized);
  });
}
