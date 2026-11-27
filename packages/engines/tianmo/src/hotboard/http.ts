const DEFAULT_HEADERS = {
  "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
  "accept": "application/json, text/plain, */*",
  "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
};

const TIMEOUT_MS = 10_000;

async function hotboardFetch(url: string, headers?: Readonly<Record<string, string>>): Promise<Response> {
  const response = await fetch(url, {
    headers: { ...DEFAULT_HEADERS, ...headers },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`HTTP ${response.status}: ${body.slice(0, 200)}`);
  }
  return response;
}

export async function fetchHotboardJson<T>(url: string, headers?: Readonly<Record<string, string>>): Promise<T> {
  const response = await hotboardFetch(url, headers);
  return await response.json() as T;
}

export async function fetchHotboardText(url: string, headers?: Readonly<Record<string, string>>): Promise<string> {
  const response = await hotboardFetch(url, headers);
  return await response.text();
}

/** 容错解析 "1,234" / "456 万" 一类热度文案(来自 hotspot-tracking-system 的 parseNumber)。 */
export function parseHotboardNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const wanMatch = value.trim().match(/^([\d.,]+)\s*万$/u);
    if (wanMatch) {
      const parsed = Number.parseFloat(wanMatch[1]!.replace(/,/g, ""));
      return Number.isFinite(parsed) ? Math.round(parsed * 10_000) : undefined;
    }
    const parsed = Number.parseFloat(value.replace(/,/g, ""));
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}
