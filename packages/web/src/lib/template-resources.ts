import { fetchJson } from "./api";

export type TemplateResourceType = "genre" | "agent" | "setting";
export type TemplateResourceState = "draft" | "ingesting" | "ready" | "failed";
export type TemplateResourceVisibility = "private" | "public";
export type TemplateResourceScope = "public" | "mine" | "admin";

export interface TemplateResourceBundle {
  schemaVersion: 1;
  type: TemplateResourceType;
  sourceId: string;
  name: string;
  summary: string;
  tags: string[];
  content: string;
  applicability: string;
  source: {
    author?: string;
    url?: string;
    license?: string;
    upstreamVersion?: string;
  };
  profile?: Record<string, unknown>;
}

export interface TemplateResource {
  assetId: string;
  slug: string;
  type: TemplateResourceType;
  name: string;
  summary: string;
  tags: string[];
  version: number;
  currentVersion: number | null;
  revision: string;
  state: TemplateResourceState;
  visibility: TemplateResourceVisibility;
  reviewStatus: string;
  reviewReason?: string;
  ownerId: string;
  official: boolean;
  bundle: TemplateResourceBundle;
  originalText?: string;
  error?: string;
  versions?: number[];
}

export type TemplateResourceCard = Omit<TemplateResource, "bundle" | "originalText" | "versions">;

export interface TemplateResourceReference {
  assetId: string;
  version: number;
  type: TemplateResourceType;
  name: string;
  id?: string;
}

export interface TemplateResourceUseResult {
  reference: TemplateResourceReference;
  content: string;
  bundle: TemplateResourceBundle;
}

const RESOURCE_PATH = "/template-resources";
const VALID_TYPES: ReadonlyArray<TemplateResourceType> = ["genre", "agent", "setting"];

export function hasLatestTemplateCandidate(resource: Pick<TemplateResource, "state" | "version" | "currentVersion">): boolean {
  return resource.state !== "ready" || resource.currentVersion !== resource.version;
}

export function initialTemplateResourceVersion(resource: Pick<TemplateResource, "state" | "version" | "currentVersion">): number | "" {
  return hasLatestTemplateCandidate(resource) ? "" : resource.currentVersion ?? resource.version;
}

export function templateResourceHistoryVersions(resource: Pick<TemplateResource, "versions" | "currentVersion">): number[] {
  return [...new Set([
    ...(resource.versions ?? []),
    ...(resource.currentVersion === null ? [] : [resource.currentVersion]),
  ])].sort((a, b) => b - a);
}

export function fetchTemplateResources(type: TemplateResourceType, scope: TemplateResourceScope): Promise<{ items: TemplateResourceCard[] }> {
  const query = new URLSearchParams({ type, scope, summary: "1" });
  return fetchJson(`${RESOURCE_PATH}?${query.toString()}`);
}

export function fetchTemplateResource(assetId: string, version?: number): Promise<{ resource: TemplateResource }> {
  const query = version === undefined ? "" : `?version=${version}`;
  return fetchJson(`${RESOURCE_PATH}/${encodeURIComponent(assetId)}${query}`);
}

export function saveTemplateResource(input: {
  bundle: TemplateResourceBundle;
  draft?: boolean;
  official?: boolean;
  assetId?: string;
  originalText?: string;
}): Promise<{ resource: TemplateResource }> {
  return fetchJson(RESOURCE_PATH, { method: "POST", body: JSON.stringify(input) });
}

export function retryTemplateResource(assetId: string): Promise<{ resource: TemplateResource }> {
  return fetchJson(`${RESOURCE_PATH}/${encodeURIComponent(assetId)}/retry`, { method: "POST", body: "{}" });
}

export function setTemplateResourceVisibility(assetId: string, visibility: TemplateResourceVisibility): Promise<{ resource: TemplateResource }> {
  return fetchJson(`${RESOURCE_PATH}/${encodeURIComponent(assetId)}/visibility`, {
    method: "PUT", body: JSON.stringify({ visibility }),
  });
}

export function reviewTemplateResource(assetId: string, reviewStatus: "approved" | "rejected", reason?: string): Promise<{ resource: TemplateResource }> {
  return fetchJson(`${RESOURCE_PATH}/${encodeURIComponent(assetId)}/review`, {
    method: "PUT", body: JSON.stringify({ reviewStatus, ...(reason?.trim() ? { reason: reason.trim() } : {}) }),
  });
}

export function exportTemplateResource(assetId: string, version?: number): Promise<TemplateResourceBundle> {
  const query = version === undefined ? "" : `?version=${version}`;
  return fetchJson(`${RESOURCE_PATH}/${encodeURIComponent(assetId)}/export${query}`);
}

export function forkTemplateResource(assetId: string): Promise<{ resource: TemplateResource }> {
  return fetchJson(`${RESOURCE_PATH}/${encodeURIComponent(assetId)}/fork`, { method: "POST", body: "{}" });
}

export function useTemplateResource(assetId: string, version: number): Promise<TemplateResourceUseResult> {
  return fetchJson(`${RESOURCE_PATH}/${encodeURIComponent(assetId)}/use`, {
    method: "POST", body: JSON.stringify({ version }),
  });
}

function randomSourceId(): string {
  const token = typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `upload-${token}`;
}

function stringField(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function plainObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function fileBaseName(fileName: string): string {
  return fileName.replace(/\.(?:md|markdown|json)$/iu, "").trim() || "未命名模板";
}

function normalizeSource(value: unknown): TemplateResourceBundle["source"] {
  const source = plainObject(value);
  if (!source) return {};
  return {
    ...(typeof source.author === "string" ? { author: source.author } : {}),
    ...(typeof source.url === "string" ? { url: source.url } : {}),
    ...(typeof source.license === "string" ? { license: source.license } : {}),
    ...(typeof source.upstreamVersion === "string" ? { upstreamVersion: source.upstreamVersion } : {}),
  };
}

function normalizeBundle(value: unknown, fallbackName: string, fallbackType: TemplateResourceType, sourceId: string, raw: string): {
  bundle: TemplateResourceBundle;
  issues: string[];
} {
  const source = plainObject(value);
  const issues: string[] = [];
  if (!source) {
    issues.push("JSON 顶层必须是模板包对象；原始内容已保留在正文中。 ");
  }
  const row = source ?? {};
  const type = VALID_TYPES.includes(row.type as TemplateResourceType) ? row.type as TemplateResourceType : fallbackType;
  if (row.type !== undefined && !VALID_TYPES.includes(row.type as TemplateResourceType)) issues.push("类型不受支持，已按当前分区填写。");
  if (typeof row.name !== "string" || !row.name.trim()) issues.push("缺少模板名称，请补充。");
  if (typeof row.summary !== "string" || !row.summary.trim()) issues.push("缺少简介，请补充后再入库。");
  if (typeof row.content !== "string" || !row.content.trim()) issues.push("缺少正文内容，请补充后再入库。");
  if (typeof row.applicability !== "string" || !row.applicability.trim()) issues.push("缺少适用范围，请补充后再入库。");
  if (row.schemaVersion !== undefined && row.schemaVersion !== 1) issues.push(`模板包版本 ${String(row.schemaVersion)} 不受支持，保存时将按 v1 编写。`);
  const bundle: TemplateResourceBundle = {
    schemaVersion: 1,
    type,
    sourceId: stringField(row.sourceId).trim() || sourceId,
    name: stringField(row.name).trim() || fallbackName,
    summary: stringField(row.summary),
    tags: Array.isArray(row.tags) ? row.tags.filter((tag): tag is string => typeof tag === "string") : [],
    content: stringField(row.content) || (source ? "" : raw),
    applicability: stringField(row.applicability),
    source: normalizeSource(row.source),
    ...(plainObject(row.profile) ? { profile: plainObject(row.profile)! } : {}),
  };
  return { bundle, issues };
}

function fallbackDigest(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const hash = [0x811c9dc5, 0x9e3779b9, 0x85ebca6b, 0xc2b2ae35];
  const primes = [0x01000193, 0x85ebca6b, 0xc2b2ae35, 0x27d4eb2f];
  for (const byte of bytes) {
    for (let index = 0; index < hash.length; index++) hash[index] = Math.imul(hash[index]! ^ byte, primes[index]!);
  }
  return hash.map(part => (part >>> 0).toString(16).padStart(8, "0")).join("");
}

async function stableSourceId(text: string): Promise<string> {
  try {
    if (typeof crypto !== "undefined" && crypto.subtle) {
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
      const hex = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
      return "upload-" + hex;
    }
  } catch { /* Use the deterministic local digest when Web Crypto is unavailable. */ }
  return "upload-" + fallbackDigest(text);
}

/**
 * Reads a JSON bundle or Markdown draft without discarding the original text.
 * Markdown is deliberately kept whole in `content`; users map its metadata in the editor.
 */
export async function parseTemplateResourceText(input: {
  text: string;
  fileName: string;
  fallbackType: TemplateResourceType;
}): Promise<{ bundle: TemplateResourceBundle; raw: string; issues: string[] }> {
  const { text, fileName, fallbackType } = input;
  const sourceId = await stableSourceId(text);
  const trimmed = text.trimStart();
  const isJson = /\.json$/iu.test(fileName) || trimmed.startsWith("{") || trimmed.startsWith("[");
  if (!isJson) {
    return {
      raw: text,
      bundle: {
        schemaVersion: 1, type: fallbackType, sourceId,
        name: fileBaseName(fileName), summary: "", tags: [], content: text,
        applicability: "", source: {},
      },
      issues: ["Markdown 正文已保留；请填写简介、标签、适用范围和来源字段。"],
    };
  }
  try {
    const parsed: unknown = JSON.parse(text);
    const normalized = normalizeBundle(parsed, fileBaseName(fileName), fallbackType, sourceId, text);
    return { ...normalized, raw: text };
  } catch (error) {
    const message = error instanceof Error ? error.message : "JSON 格式无法解析";
    return {
      raw: text,
      bundle: {
        schemaVersion: 1, type: fallbackType, sourceId,
        name: fileBaseName(fileName), summary: "", tags: [], content: text,
        applicability: "", source: {},
      },
      issues: [`JSON 解析失败：${message}。原始内容保留在下方正文，可手动整理后保存草稿。`],
    };
  }
}

export function newTemplateResourceBundle(type: TemplateResourceType): TemplateResourceBundle {
  return {
    schemaVersion: 1, type, sourceId: randomSourceId(), name: "", summary: "", tags: [],
    content: "", applicability: "", source: {},
  };
}
