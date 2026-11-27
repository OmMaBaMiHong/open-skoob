import { createHash } from "node:crypto";
import { posix } from "node:path";
import yaml from "js-yaml";
import { z } from "zod";
import { CapabilitySkillManifestSchema, type CapabilitySkillManifest } from "./types.js";

export const SkillPackageSchema = z.object({ files: z.array(z.object({ path: z.string().min(1).max(512), content: z.string() }).strict()).min(1).max(256) }).strict();
export type SkillPackageInput = z.infer<typeof SkillPackageSchema>;
export type SkillPackageIssue = { code: string; path: string; message: string };
export type SkillPackageValidation = {
  valid: boolean; issues: SkillPackageIssue[]; files: SkillPackageInput["files"]; packageHash: string;
  manifest?: CapabilitySkillManifest; scripts: { path: string; runtime: "python" | "node" | "typescript" | "shell" }[];
  legacyManifest?: { id: string; name: string; description: string };
};
const stableId = z.string().max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const text = (max: number) => z.string().trim().min(1).max(max);

/** A catalog declaration is advisory; package validation runs only on an actual read. */
export function parseSkillDeclaration(raw: string): CapabilitySkillManifest | undefined {
  const match = /^---[ \t]*\n([\s\S]*?)\n---/.exec(raw);
  if (!match) return undefined;
  try {
    const data = z.record(z.unknown()).parse(yaml.load(match[1]!, { schema: yaml.JSON_SCHEMA }));
    return CapabilitySkillManifestSchema.parse({ ...data, id: data.id ?? data.name, whenToUse: data.whenToUse ?? data.description, body: "", source: "db" });
  } catch { return undefined; }
}

/** Standard fields are enough. Legacy Skoob packages may keep a display name
 * distinct from their explicit stable id. Original file bytes remain untouched. */
export function parseSkillPackageManifest(raw: string, source: "external" | "db" = "external"): CapabilitySkillManifest {
  const normalized = raw.replace(/^\uFEFF/, "").replaceAll("\r\n", "\n");
  const match = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)([\s\S]*)$/.exec(normalized);
  if (!match) throw new Error("SKILL.md 必须包含完整的 YAML frontmatter 与正文");
  const data = z.record(z.unknown()).parse(yaml.load(match[1]!, { schema: yaml.JSON_SCHEMA }));
  const name = text(source === "db" ? 256 : 64).parse(data.name), description = text(1024).parse(data.description);
  // Published book IDs include source identity and revision; they predate the authoring name limit.
  const id = source === "db"
    ? z.string().max(256).regex(/^[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*$/u).parse(data.id ?? name)
    : stableId.parse(data.id ?? name);
  if (data.compatibility !== undefined) text(500).parse(data.compatibility);
  if (data.metadata !== undefined) z.record(z.string()).parse(data.metadata);
  if (data["allowed-tools"] !== undefined) text(2048).parse(data["allowed-tools"]);
  const declaration = source === "db" && ["longform-writing", "open-world-play", "interactive-film-authoring"].includes(id);
  return CapabilitySkillManifestSchema.parse({ ...data, id, name, description, whenToUse: data.whenToUse ?? description, body: (declaration ? z.string().max(8 * 1024 * 1024) : text(8 * 1024 * 1024)).parse(match[2]!.trim()), source,
    assetId: undefined, version: undefined, packageHash: undefined,
    toolHints: [...new Set([...z.array(z.string().min(1)).parse(data.toolHints ?? []), ...(typeof data["allowed-tools"] === "string" ? data["allowed-tools"].trim().split(/\s+/) : [])])] });
}

function validPath(path: string) {
  return !/[\\:\x00-\x1f\x7f]/.test(path) && path.split("/").length <= 16 && path.split("/").every(part => part && part !== "." && part !== "..");
}
function references(content: string): string[] {
  const found: string[] = [];
  for (const match of content.matchAll(/!?\[[^\]\n]*\]\(\s*(?:<([^>]+)>|([^\s)]+))(?:\s+[^)]*)?\)/g)) found.push(match[1] ?? match[2]!);
  for (const match of content.matchAll(/(?:^|[\s`"'(])((?:scripts|references|assets)\/[^\s`"'<>),;，。]+)/gm)) found.push(match[1]!);
  return [...new Set(found)];
}

/** Validation reports structural and resource failures; it never executes code
 * or treats allowed-tools as an authorization grant. */
export function validateSkillPackage(input: unknown, options: { availableTools?: readonly string[] } = {}): SkillPackageValidation {
  return validatePackage(input, options);
}

/** Existing database records may contain a plain instruction document. Their
 * identity comes from trusted asset metadata; authoring new packages stays strict. */
export function validateStoredSkillPackage(input: unknown, legacyManifest: { id: string; name: string; description: string }): SkillPackageValidation {
  return validatePackage(input, { legacyManifest });
}

function validatePackage(input: unknown, options: { availableTools?: readonly string[]; legacyManifest?: { id: string; name: string; description: string } }): SkillPackageValidation {
  const result: SkillPackageValidation = { valid: false, issues: [], files: [], packageHash: "", scripts: [] };
  const issue = (code: string, path: string, message: string) => { result.issues.push({ code, path, message }); };
  const parsed = SkillPackageSchema.safeParse(input);
  if (!parsed.success) { issue("INVALID_PACKAGE", "", "文件包需要1至256份含path/content的文件"); return result; }
  result.files = [...parsed.data.files].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const paths = new Set<string>(); let total = 0;
  for (const file of result.files) {
    const normalized = file.path.normalize("NFC");
    if (!validPath(file.path)) issue("INVALID_PATH", file.path, "文件必须使用包内相对路径，不能越界");
    if (paths.has(normalized)) issue("DUPLICATE_PATH", file.path, "文件路径重复或Unicode归一化后冲突");
    paths.add(normalized);
    const size = Buffer.byteLength(file.content); total += size;
    if (size > 8 * 1024 * 1024 || file.content.includes("\0")) issue("INVALID_FILE", file.path, "文本文件不能含NUL或超过8MiB");
    const extension = posix.extname(file.path).toLowerCase();
    const runtimes: Record<string, "python" | "node" | "typescript" | "shell"> = { ".py": "python", ".js": "node", ".mjs": "node", ".cjs": "node", ".ts": "typescript", ".sh": "shell" };
    const runtime = runtimes[extension];
    if (runtime && file.path.startsWith("scripts/")) result.scripts.push({ path: file.path, runtime });
  }
  if (total > 64 * 1024 * 1024) issue("PACKAGE_TOO_LARGE", "", "技能包内容不能超过64MiB");
  const skill = result.files.find(file => file.path === "SKILL.md");
  if (!skill) issue("MISSING_SKILL", "SKILL.md", "技能包缺少SKILL.md");
  else {
    try {
      const plain = !/^---[ \t]*(?:\r?\n|$)/.test(skill.content.replace(/^\uFEFF/, ""));
      if (plain && options.legacyManifest) {
        result.legacyManifest = z.object({ id: stableId, name: z.string().trim().min(1), description: z.string().trim().min(1) }).strict().parse(options.legacyManifest);
        result.manifest = CapabilitySkillManifestSchema.parse({ ...result.legacyManifest, source: "db", whenToUse: result.legacyManifest.description,
          body: text(8 * 1024 * 1024).parse(skill.content.replace(/^\uFEFF/, "")) });
      } else result.manifest = parseSkillPackageManifest(skill.content, options.legacyManifest ? "db" : "external");
    }
    catch { issue("INVALID_MANIFEST", "SKILL.md", "请检查YAML、稳定name/id、description与非空正文；标准元数据只需name和description"); }
  }
  for (const file of result.files.filter(file => file.path.endsWith(".md"))) {
    for (const ref of references(file.content)) {
      if (/^(?:https?:|mailto:|#)/i.test(ref)) continue;
      if (/^[a-z][a-z0-9+.-]*:/i.test(ref)) { issue("INVALID_REFERENCE", file.path, "资源引用不允许宿主文件或可执行URL协议"); continue; }
      let path: string;
      try { path = decodeURIComponent(ref.split(/[?#]/)[0]!); } catch { issue("INVALID_REFERENCE", file.path, "资源引用编码无效"); continue; }
      // Conventional scripts/references/assets links are skill-root relative;
      // other links in resource documents resolve beside that document.
      const target = /^(scripts|references|assets)\//.test(path) ? path : posix.normalize(posix.join(posix.dirname(file.path), path));
      if (path.startsWith("/") || !validPath(target)) issue("INVALID_REFERENCE", file.path, `资源引用越界：${ref}`);
      else if (!paths.has(target.normalize("NFC"))) issue("MISSING_RESOURCE", file.path, `资源引用不存在：${ref}`);
    }
  }
  if (options.availableTools) {
    for (const tool of new Set([...(result.manifest?.toolHints ?? []), ...(result.scripts.length ? ["workspace_exec"] : [])])) {
      if (!options.availableTools.includes(tool)) issue("TOOL_UNAVAILABLE", "SKILL.md", `当前会话不能使用声明的工具：${tool}`);
    }
  }
  result.packageHash = createHash("sha256").update(JSON.stringify({ files: result.files, ...(result.legacyManifest ? { legacyManifest: result.legacyManifest } : {}) })).digest("hex");
  result.valid = result.issues.length === 0; return result;
}
