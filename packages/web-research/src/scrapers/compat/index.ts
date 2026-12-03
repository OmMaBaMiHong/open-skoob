export { parseFrontmatter } from "./frontmatter.js";
export { compareVersions } from "./version.js";
export { formatNumber } from "./format.js";

export function tryParseJson<T = unknown>(content: string): T | null {
  try { return JSON.parse(content) as T; } catch { return null; }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const ptree = {
  combineSignals(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
    return AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(timeoutMs)]);
  },
};

export const USER_AGENT = "skoob-research/1.0";
// The former one-shot worker's explicit env whitelist excluded these secrets.
export const $env: { GITHUB_TOKEN?: string; GH_TOKEN?: string } = Object.freeze({});
