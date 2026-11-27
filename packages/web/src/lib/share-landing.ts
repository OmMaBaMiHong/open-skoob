/** A share selects once; the URL carries that choice across refreshes and recipients. */
export const shareLandingTemplates = ["a", "b", "c"] as const;
export type ShareLandingTemplate = typeof shareLandingTemplates[number];
export const shareLandingNames = { a: "书卷特刊", b: "世界图谱展", c: "作品首映页" } as const;

export function pickShareLandingTemplate(random = Math.random): ShareLandingTemplate {
  return shareLandingTemplates[Math.min(2, Math.max(0, Math.floor(random() * 3)))];
}

export function shareLandingUrl(origin: string, path: string, template: ShareLandingTemplate): string {
  const url = new URL(path, origin);
  url.searchParams.set("template", template);
  return url.toString();
}

export function resolveShareLandingTemplate(search: string, token: string): ShareLandingTemplate {
  const value = new URLSearchParams(search).get("template");
  if (value === "a" || value === "b" || value === "c") return value;
  // Existing URLs have no choice attached. Give them a stable, distributed default.
  let hash = 0;
  for (const char of token) hash = (Math.imul(hash, 31) + char.charCodeAt(0)) >>> 0;
  return shareLandingTemplates[hash % 3];
}
