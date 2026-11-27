import { createHash } from "node:crypto";
import { z } from "zod";
import { SkillAssetIdsSchema, assessPersonaEvolution } from "@skoob/engine-contracts";

const optionalText = z.string().trim().max(2_000).optional();
const ProfileSchema = z.object({ skillAssetIds: SkillAssetIdsSchema.optional() }).catchall(z.unknown()).optional();

export const TemplateResourceBundleSchema = z.object({
  schemaVersion: z.literal(1),
  type: z.enum(["genre", "agent", "setting"]),
  sourceId: z.string().trim().min(1).max(200),
  name: z.string().trim().min(1).max(200),
  summary: z.string().trim().max(5_000),
  applicability: z.string().max(8_000),
  tags: z.array(z.string().trim().min(1).max(80)).max(40),
  content: z.string().max(750_000),
  source: z.object({
    author: optionalText,
    url: z.string().trim().max(2_048).optional(),
    license: optionalText,
    upstreamVersion: optionalText,
  }).strict().default({}),
  profile: ProfileSchema,
}).strict();

export type TemplateResourceBundle = z.infer<typeof TemplateResourceBundleSchema>;
export type TemplateResourceType = TemplateResourceBundle["type"];

const sectionAliases: Record<TemplateResourceType, ReadonlyArray<ReadonlyArray<string>>> = {
  genre: [
    ["适用题材", "適用題材", "适用范围", "適用範圍", "applicability"],
    ["阅读体验", "readerexperience"],
    ["核心推进机制", "核心推進機制", "推进机制", "推進機制", "coremechanism"],
    ["规则及边界", "规则与边界", "rulesandboundaries"],
    ["阶段写法", "阶段策略", "stages"],
    ["样例", "示例", "example"],
  ],
  agent: [
    ["动机", "核心欲望与目标", "motivation"],
    ["性格与行为边界", "核心缺陷与冲突", "性格", "personalityandboundaries"],
    ["能力代价", "能力与代价", "能力与资源", "costofabilities"],
    ["关系", "关系动态", "relationships"],
    ["成长", "成长弧线", "growth"],
    ["声音样例", "声音", "voicesample"],
  ],
  setting: [
    ["类型", "kind"],
    ["核心属性", "coreattributes"],
    ["适用世界", "适用范围", "scope"],
    ["作用与限制", "作用和限制", "purposeandlimits"],
    ["关联对象", "关联", "relatedentities"],
    ["样例", "示例", "example"],
  ],
};

const normalizeField = (value: string): string => value
  .normalize("NFKC")
  .toLowerCase()
  .replace(/[\s_\-·:：/\\]+/gu, "");

function meaningful(value: unknown): boolean {
  if (typeof value === "string") return value.trim().length >= 3;
  if (typeof value === "number" || typeof value === "boolean") return true;
  if (Array.isArray(value)) return value.some(meaningful);
  if (value && typeof value === "object") return Object.values(value).some(meaningful);
  return false;
}

function hasUntrustedControlFields(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasUntrustedControlFields);
  if (!value || typeof value !== "object") return false;
  for (const [key, nested] of Object.entries(value)) {
    const normalized = normalizeField(key);
    if (["owner", "ownerid", "creatoruserid", "permissions", "tools", "toolpermissions", "allowedtools", "memorydigest", "evolution", "usermemory", "userconfigured", "evolvedprofile", "capabilityassessment", "relationshipmemory"].includes(normalized)) return true;
    if (hasUntrustedControlFields(nested)) return true;
  }
  return false;
}

export function templateResourceReadiness(bundle: TemplateResourceBundle): { ready: boolean; missing: string[] } {
  const missing: string[] = [];
  if (bundle.summary.trim().length < 8) missing.push("summary");
  if (bundle.applicability.trim().length < 8) missing.push("applicability");
  if (bundle.content.trim().length < 120) missing.push("content");
  if (hasUntrustedControlFields(bundle.profile)) missing.push("profile contains server-owned permissions or ownership fields");

  const headings = new Set(bundle.content.split(/\r?\n/u).flatMap((line) => {
    const match = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/u.exec(line);
    return match ? [normalizeField(match[1] ?? "")] : [];
  }));
  const profileKeys = new Map(Object.entries(bundle.profile ?? {}).map(([key, value]) => [normalizeField(key), value]));
  const presentSections = sectionAliases[bundle.type].filter((aliases) => aliases.some((alias) => {
    const normalized = normalizeField(alias);
    return headings.has(normalized) || meaningful(profileKeys.get(normalized));
  })).length;
  if (presentSections < 2) missing.push("two type-specific structured sections or fields");
  return { ready: missing.length === 0, missing };
}

export function templateResourceSecurityIssue(bundle: TemplateResourceBundle): string | null {
  return hasUntrustedControlFields(bundle.profile)
    ? "Profile cannot define server-owned ownership, tool permissions or private memory."
    : null;
}

/** 适配原模板字段及 Markdown 分节；不生成另一份画像。 */
export function templateResourceAssessmentProfile(bundle: TemplateResourceBundle) {
  return { name: bundle.name, bio: bundle.summary, content: bundle.content, ...bundle.profile };
}

export function templateResourceEvolution(bundle: TemplateResourceBundle, assessment?: unknown) {
  if (bundle.type === "genre") return { stage: null, missing: [] };
  return assessPersonaEvolution(templateResourceAssessmentProfile(bundle), {
    kind: bundle.type === "setting" ? "setting" : "role", assessment,
  });
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, nested]) => [key, canonicalize(nested)]));
  }
  return value;
}

export function canonicalTemplateResourceJson(bundle: TemplateResourceBundle): string {
  return JSON.stringify(canonicalize(bundle));
}

export function templateResourceDigest(bundle: TemplateResourceBundle): string {
  return createHash("sha256").update(canonicalTemplateResourceJson(bundle)).digest("hex");
}

export function templateResourceSlug(ownerId: string, sourceId: string): string {
  const identity = createHash("sha256").update(`${ownerId}\0${sourceId}`).digest("hex").slice(0, 40);
  return `resource-${identity}`;
}

export function templateResourceGraphId(slug: string, revision: string): string {
  return `template-resource:${slug}:${revision}`;
}
