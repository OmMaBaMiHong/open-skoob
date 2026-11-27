import { load, type CheerioAPI } from "cheerio";
import { localeToKl } from "./query-locale.js";
import { renderNativeSearchPage } from "./browser.js";
import { applyQueryConstraints, formatQuery, formatScraperQuery, GOOGLE_QUERY_SYNTAX, parseSearchQuery, type QuerySyntax } from "./query.js";
import { WEB_SEARCH_PROVIDERS, WebResearchError } from "./types.js";
import type { BrowserSearchRequest, WebResearchPorts, WebSearchProvider, WebSearchResponse, WebSearchSource } from "./types.js";

const DEFAULT_COUNT = 10;
const MAX_COUNT = 30;
const SEARCH_TIMEOUT_MS = 60_000;

function countValue(count: number | undefined): number {
  return Math.max(1, Math.min(MAX_COUNT, Math.trunc(Number.isFinite(count) ? count! : DEFAULT_COUNT)));
}

function withDeadline(signal: AbortSignal, ms = SEARCH_TIMEOUT_MS): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(ms)]);
}

function addAge(source: WebSearchSource): WebSearchSource {
  if (source.publishedDate) {
    const date = Date.parse(source.publishedDate);
    if (!Number.isNaN(date)) source.ageSeconds = Math.max(0, Math.floor((Date.now() - date) / 1000));
  }
  return source;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function textField(row: Record<string, unknown>, ...names: string[]): string | undefined {
  for (const name of names) {
    const value = row[name];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function collectSources(value: unknown, limit: number): WebSearchSource[] {
  const root = asRecord(value);
  if (!root && !Array.isArray(value)) return [];
  const record = root ?? {};
  const data = record.data;
  const candidates: unknown[] = [Array.isArray(value) ? value : undefined,
    record.results, record.search_results, record.organic, record.organic_results,
    record.data, asRecord(record.web)?.results, asRecord(data)?.results, asRecord(data)?.search,
    asRecord(data)?.web, asRecord(data)?.news, asRecord(data)?.video, record.structuredContent,
    asRecord(record.structuredContent)?.search_result, asRecord(record.structuredContent)?.results,
    asRecord(record.structuredContent)?.data,
    asRecord(record.result)?.structuredContent, asRecord(record.result)?.data, asRecord(record.result)?.search_result,
    asRecord(record.response)?.results, record.search_result, record.sources];
  const content = Array.isArray(record.content) ? record.content : Array.isArray(asRecord(record.result)?.content) ? asRecord(record.result)!.content as unknown[] : [];
  for (const item of content) {
    const text = textField(asRecord(item) ?? {}, "text");
    if (!text) continue;
    try {
      const once: unknown = JSON.parse(text);
      candidates.push(once);
      if (typeof once === "string") candidates.push(JSON.parse(once) as unknown);
    } catch { /* Human-readable MCP content is parsed by provider-specific handlers. */ }
  }
  const arrays = candidates.filter(Array.isArray) as unknown[][];
  const rows = arrays.find(items => items.length > 0) ?? arrays[0];
  if (!rows) return [];
  const sources: WebSearchSource[] = [];
  const seen = new Set<string>();
  for (const item of rows) {
    const row = asRecord(item);
    if (!row) continue;
    const url = textField(row, "url", "link", "href");
    if (!url || seen.has(url)) continue;
    const title = load(textField(row, "title", "name", "headline", "site_name") ?? url).text().trim() || url;
    const excerptList = Array.isArray(row.excerpts)
      ? row.excerpts.map(item => typeof item === "string" ? item : textField(asRecord(item) ?? {}, "text", "excerpt")).filter(Boolean).join("\n\n")
      : undefined;
    const extraSnippets = Array.isArray(row.extra_snippets) ? row.extra_snippets.filter((item): item is string => typeof item === "string") : [];
    const primarySnippet = textField(row, "snippet", "description", "summary", "content", "text", "excerpt", "markdown");
    const cleanParts = [primarySnippet, ...extraSnippets].filter((value): value is string => Boolean(value))
      .map(value => load(value).text().trim()).filter(Boolean);
    const snippet = cleanParts.length ? cleanParts.join(extraSnippets.length ? "\n" : " ") : excerptList;
    const publishedDate = textField(row, "publishedDate", "published_date", "publish_date", "date", "published_at", "published", "age", "time");
    const author = textField(row, "author", "media", "site_name");
    sources.push(addAge({ title, url, ...(snippet ? { snippet } : {}),
      ...(publishedDate ? { publishedDate } : {}), ...(author ? { author } : {}) }));
    seen.add(url);
    if (sources.length >= limit) break;
  }
  return sources;
}

function parseExaMcpText(text: string): WebSearchSource[] {
  const sources: WebSearchSource[] = [];
  const blocks = text.split(/\n\s*\n(?=Title:)/);
  for (const block of blocks) {
    const title = block.match(/^Title:\s*(.+)$/im)?.[1]?.trim();
    const url = block.match(/^URL:\s*(https?:\/\/\S+)\s*$/im)?.[1]?.trim();
    const author = block.match(/^Author:\s*(.+)$/im)?.[1]?.trim();
    const publishedDate = block.match(/^Published Date:\s*(.+)$/im)?.[1]?.trim();
    const content = block.match(/^Text:\s*([\s\S]*)$/im)?.[1]?.trim();
    if (!url) continue;
    sources.push({
      title: title || url,
      url,
      ...(content ? { snippet: content } : {}),
      ...(author ? { author } : {}),
      ...(publishedDate ? { publishedDate } : {}),
    });
  }
  return sources;
}

async function readJson(response: Response, provider: string): Promise<unknown> {
  const raw = await response.text();
  if (!response.ok) {
    const status = response.status;
    const label = /credit|quota|insufficient/i.test(raw) ? "credits exhausted"
      : status === 401 ? "401 unauthorized" : status === 403 ? "403 forbidden" : `HTTP ${status}`;
    throw new WebResearchError(`${provider}: ${label}`, provider, status);
  }
  try { return JSON.parse(raw) as unknown; }
  catch { throw new WebResearchError(`${provider}: invalid JSON response`, provider, 502); }
}

async function fetchMcpSources(
  provider: "exa" | "parallel",
  url: string,
  method: string,
  params: Record<string, unknown>,
  ports: WebResearchPorts,
  headers: Record<string, string> = {},
): Promise<{ sources: WebSearchSource[]; requestId?: string }> {
  const id = crypto.randomUUID();
  const response = await ports.fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    signal: withDeadline(ports.signal),
  });
  const raw = await response.text();
  if (!response.ok) throw new WebResearchError(`${provider}: MCP HTTP ${response.status}`, provider, response.status);
  let payload: unknown;
  const eventData = raw.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5).trim()).filter(Boolean);
  for (const data of [...eventData].reverse()) {
    try { payload = JSON.parse(data) as unknown; break; } catch { /* Try the next event. */ }
  }
  if (payload === undefined) {
    try { payload = JSON.parse(raw) as unknown; }
    catch { throw new WebResearchError(`${provider}: invalid MCP response`, provider, 502); }
  }
  const envelope = asRecord(payload);
  if (envelope?.error) throw new WebResearchError(`${provider}: MCP error`, provider);
  const result = asRecord(envelope?.result);
  if (result?.isError === true) {
    const first = Array.isArray(result.content) ? asRecord(result.content[0]) : undefined;
    throw new WebResearchError(textField(first ?? {}, "text") ?? `${provider}: MCP tool failed`, provider);
  }
  const content = Array.isArray(result?.content) ? result.content : [];
  for (const item of content) {
    const text = textField(asRecord(item) ?? {}, "text");
    if (!text) continue;
    try {
      const decoded: unknown = JSON.parse(text);
      const sources = collectSources(decoded, MAX_COUNT);
      if (sources.length) return { sources, requestId: textField(asRecord(decoded) ?? {}, "requestId", "request_id", "search_id", "id")
        ?? textField(asRecord(result?.structuredContent) ?? {}, "requestId", "request_id", "search_id", "id")
        ?? textField(result ?? {}, "requestId", "request_id", "search_id", "id") };
    } catch {
      if (provider === "exa") {
        const sources = parseExaMcpText(text);
        if (sources.length) return { sources, requestId: textField(result ?? {}, "requestId", "request_id", "search_id", "id") };
      }
    }
  }
  const sources = collectSources(result?.structuredContent ?? result, MAX_COUNT);
  if (!sources.length && !result) throw new WebResearchError(`${provider}: unexpected MCP response`, provider, 502);
  return { sources, requestId: textField(result ?? {}, "requestId", "request_id", "search_id", "id")
    ?? textField(asRecord(result?.structuredContent) ?? {}, "requestId", "request_id", "search_id", "id") };
}

async function fetchZaiTool(
  ports: WebResearchPorts,
  apiKey: string,
  query: string,
  count: number,
): Promise<unknown> {
  const endpoint = "https://api.z.ai/api/mcp/web_search_prime/mcp";
  let sessionId: string | undefined;
  const post = async (method: string, params: Record<string, unknown>, expectResponse: boolean): Promise<unknown> => {
    const headers: Record<string, string> = {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    if (sessionId) headers["mcp-session-id"] = sessionId;
    const body: Record<string, unknown> = { jsonrpc: "2.0", method, params };
    if (expectResponse) body.id = crypto.randomUUID();
    const response = await ports.fetch(endpoint, {
      method: "POST", headers, body: JSON.stringify(body), signal: withDeadline(ports.signal),
    });
    sessionId = response.headers.get("mcp-session-id") ?? sessionId;
    const raw = expectResponse ? await response.text() : "";
    if (!response.ok) throw new WebResearchError(`zai: MCP HTTP ${response.status}: ${raw.slice(0, 500)}`, "zai", response.status);
    if (!expectResponse) return undefined;
    const events = raw.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5).trim()).filter(Boolean);
    let payload: unknown;
    for (const candidate of [...events].reverse()) {
      try { payload = JSON.parse(candidate) as unknown; break; } catch { /* use next event */ }
    }
    if (payload === undefined) {
      try { payload = JSON.parse(raw) as unknown; }
      catch { throw new WebResearchError("zai: invalid MCP response", "zai", 502); }
    }
    const envelope = asRecord(payload);
    if (envelope?.error) throw new WebResearchError(`zai: MCP error: ${textField(asRecord(envelope.error) ?? {}, "message") ?? "Unknown error"}`, "zai");
    return envelope?.result ?? payload;
  };

  await post("initialize", {
    protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "omp-coding-agent", version: "1.0.0" },
  }, true);
  await post("notifications/initialized", {}, false);
  const attempts: Array<Record<string, unknown>> = [
    { query, count },
    { search_query: query, count },
    { search_query: query, search_engine: "search-prime", count },
  ];
  let lastError: unknown;
  for (const args of attempts) {
    try { return await post("tools/call", { name: "web_search_prime", arguments: args }, true); }
    catch (error) {
      lastError = error;
      const message = error instanceof Error ? error.message.toLowerCase() : "";
      if (!(error instanceof WebResearchError) || (!/invalid|argument|search_query|query/i.test(message) && error.status !== 400)) throw error;
    }
  }
  throw lastError;
}

function parseKagi(payload: unknown, count: number): { sources: WebSearchSource[]; answer?: string; relatedQuestions?: string[]; requestId?: string } {
  const root = asRecord(payload);
  const data = asRecord(root?.data);
  if (!data) return { sources: collectSources(payload, count) };
  const taggedRows: unknown[] = [];
  for (const [key, tag] of [["search", ""], ["video", "[Video] "], ["news", "[News] "], ["infobox", "[Info] "]] as const) {
    const rows = Array.isArray(data[key]) ? data[key] as unknown[] : [];
    for (const item of rows) {
      const row = asRecord(item);
      if (!row) continue;
      taggedRows.push({ ...row, title: `${tag}${textField(row, "title") ?? ""}`.trim(), snippet: textField(row, "snippet", "description") });
    }
  }
  const sources = collectSources({ results: taggedRows }, count);
  const directAnswers = Array.isArray(data.direct_answer) ? data.direct_answer : [];
  const answer = directAnswers.map(item => textField(asRecord(item) ?? {}, "answer", "text", "snippet")).find(Boolean);
  const questions = (Array.isArray(data.adjacent_question) ? data.adjacent_question : [])
    .map(item => {
      const row = asRecord(item) ?? {};
      return textField(row, "question", "title") ?? textField(asRecord(row.props) ?? {}, "question");
    }).filter((value): value is string => Boolean(value));
  const related = (Array.isArray(data.related_search) ? data.related_search : [])
    .map(item => textField(asRecord(asRecord(item)?.props) ?? {}, "query") ?? textField(asRecord(item) ?? {}, "query"))
    .filter((value): value is string => Boolean(value));
  const meta = asRecord(root?.meta);
  return { sources, ...(answer ? { answer } : {}), ...(questions.length || related.length ? { relatedQuestions: [...questions, ...related] } : {}),
    ...(textField(meta ?? {}, "id", "trace") ? { requestId: textField(meta ?? {}, "id", "trace") } : {}) };
}

function hasRecognizedResultShape(provider: string, payload: unknown): boolean {
  const root = asRecord(payload);
  if (!root) return Array.isArray(payload) && provider === "jina";
  if (provider === "brave") return Array.isArray(asRecord(root.web)?.results);
  if (provider === "jina") return Array.isArray(root) || Array.isArray(root.data);
  if (provider === "zai") return Array.isArray(root.search_result) || Array.isArray(root.results)
    || Array.isArray(asRecord(root.structuredContent)?.search_result)
    || Array.isArray(asRecord(root.structuredContent)?.results)
    || (Array.isArray(root.content) && root.content.some(item => Boolean(textField(asRecord(item) ?? {}, "text"))));
  if (provider === "kagi") return asRecord(root.data) !== undefined;
  if (provider === "firecrawl") return Array.isArray(root.data) || Array.isArray(asRecord(root.data)?.web);
  return Array.isArray(root.results) || Array.isArray(root.search_results) || Array.isArray(root.organic_results);
}

function normalizeHtmlText(value: string | undefined): string | undefined {
  const text = value?.replace(/\s+/g, " ").trim();
  return text || undefined;
}

function validExternalUrl(href: string | undefined, base: string, provider: string): string | undefined {
  if (!href) return undefined;
  try {
    const url = new URL(href, base);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    const host = url.hostname.toLowerCase();
    if (provider === "duckduckgo") {
      const wrapped = url.searchParams.get("uddg");
      if (wrapped) return validExternalUrl(wrapped, base, "other");
    }
    if (provider === "google" && (host === "www.google.com" || host === "google.com" || host.endsWith(".google.com"))) {
      const target = url.searchParams.get("q") ?? url.searchParams.get("url");
      if (target) return validExternalUrl(target, base, "other");
      return undefined;
    }
    if ((provider === "ecosia" && (host === "ecosia.org" || host.endsWith(".ecosia.org")))
      || (provider === "startpage" && (host === "startpage.com" || host.endsWith(".startpage.com")))) return undefined;
    return url.href;
  } catch { return undefined; }
}

function parseScraperResults(provider: string, html: string, baseUrl: string, count: number): WebSearchSource[] {
  const $ = load(html);
  const sources: WebSearchSource[] = [];
  const append = (titleValue: string | undefined, href: string | undefined, snippetValue: string | undefined) => {
    const title = normalizeHtmlText(titleValue);
    const url = validExternalUrl(href, baseUrl, provider);
    if (!title || !url || sources.some(source => source.url === url)) return;
    const snippet = normalizeHtmlText(snippetValue);
    sources.push({ title, url, ...(snippet ? { snippet } : {}) });
  };
  if (provider === "duckduckgo") {
    $("div.result").each((_index, element) => {
      const block = $(element);
      append(block.find("a.result__a").first().text(), block.find("a.result__a").first().attr("href"),
        block.find(".result__snippet").first().text());
    });
  } else if (provider === "startpage") {
    $("div.result").each((_index, element) => {
      const block = $(element);
      const anchor = block.find("a.result-link").first();
      append(anchor.find("h2, h3").first().text() || anchor.text(), anchor.attr("href"), block.find("p.description").first().text());
    });
  } else if (provider === "ecosia") {
    $('article[data-test-id="organic-result"]').each((_index, element) => {
      const block = $(element);
      const title = block.find('[data-test-id="result-title"]').first();
      append(title.text(), title.closest("a").attr("href"),
        block.find('[data-test-id="web-result-description"], [data-test-id="result-description"]').first().text());
    });
  } else if (provider === "google") {
    $("h3").each((_index, element) => {
      const title = $(element);
      const container = title.closest(".tF2Cxc, .MjjYud, .Gx5Zad").first();
      const snippet = container.find(".VwiC3b, .IsZvec, .aCOpRe").first().text();
      append(title.text(), title.closest("a").attr("href"), snippet);
    });
  } else if (provider === "mojeek") {
    $("ul.results-standard > li").each((_index, element) => {
      const block = $(element);
      const anchor = block.find("h2 a.title, a.title").first();
      append(anchor.text(), anchor.attr("href"), block.find("p.s").first().text());
    });
  }
  return sources.slice(0, count);
}

function hasSearchChallenge(provider: string, status: number, url: string, html: string): boolean {
  if (provider === "google") return status === 403 || status === 429 || url.includes("/sorry/")
    || /unusual traffic|g-recaptcha|\/httpservice\/retry\/enablejs/i.test(html);
  if (provider === "ecosia") return status === 403 || status === 429 || html.includes("Ecosia Firewall")
    || html.includes("_cf_chl_opt") || html.includes("/cdn-cgi/challenge-platform/");
  if (provider === "mojeek") return /altcha-widget|captcha-wrap|sending automated queries/i.test(html) && !html.includes("results-standard");
  if (provider === "startpage") return /\/\/(?:www\.)?startpage\.com\/(?:en\/)?errors\/|component---src-pages-captcha|\/sp\/captcha/i.test(url + "\n" + html);
  return false;
}

async function getHtml(
  provider: "duckduckgo" | "startpage" | "google" | "ecosia" | "mojeek",
  url: string,
  ports: WebResearchPorts,
  init?: RequestInit,
  homeUrl?: string,
): Promise<{ html: string; url: string; status: number }> {
  const signal = withDeadline(ports.signal);
  const browserFallback = ports.renderSearchPage && ["google", "ecosia", "mojeek"].includes(provider);
  let response: Response;
  try { response = await ports.fetch(url, { ...init, signal }); }
  catch (error) {
    signal.throwIfAborted();
    if (!browserFallback || !ports.renderSearchPage) throw error;
    return ports.renderSearchPage({ provider: provider as BrowserSearchRequest["provider"], url, homeUrl: homeUrl ?? url }, signal);
  }
  const html = await response.text();
  const page = { html, url: response.url || url, status: response.status };
  if (browserFallback && ports.renderSearchPage && (page.status < 200 || page.status >= 300 || hasSearchChallenge(provider, page.status, page.url, page.html))) {
    const rendered = await ports.renderSearchPage({ provider: provider as BrowserSearchRequest["provider"], url, homeUrl: homeUrl ?? url }, signal);
    return rendered;
  }
  if (!hasSearchChallenge(provider, page.status, page.url, page.html)) return page;
  const message = provider === "google" ? "Google blocked the browser search with an automated-traffic challenge"
    : provider === "ecosia" ? "Ecosia blocked the request with a Cloudflare bot challenge"
    : provider === "mojeek" ? "Mojeek blocked the request with an ALTCHA challenge"
    : `${provider} returned a search challenge`;
  throw new WebResearchError(message, provider, 429);
}

function scraperUrl(provider: string, query: string, count: number): { url: string; home?: string } {
  const encoded = encodeURIComponent(query);
  if (provider === "google") {
    const url = new URL("https://www.google.com/search");
    url.searchParams.set("q", query); url.searchParams.set("num", String(count));
    url.searchParams.set("hl", "en"); url.searchParams.set("gl", "us"); url.searchParams.set("udm", "14"); url.searchParams.set("pws", "0");
    return { url: url.href, home: "https://www.google.com/" };
  }
  if (provider === "ecosia") return { url: `https://www.ecosia.org/search?q=${encoded}`, home: "https://www.ecosia.org/" };
  if (provider === "mojeek") return { url: `https://www.mojeek.de/search?q=${encoded}&t=${count}&arc=none&lang=en&lb=en&theme=dark`, home: "https://www.mojeek.de/?arc=none&lang=en&lb=en&theme=dark" };
  if (provider === "startpage") return { url: `https://www.startpage.com/sp/search?query=${encoded}` };
  return { url: "https://html.duckduckgo.com/html/" };
}

async function searchScraper(provider: "duckduckgo" | "startpage" | "google" | "ecosia" | "mojeek", query: string, count: number, ports: WebResearchPorts): Promise<WebSearchSource[]> {
  const syntax = provider === "mojeek" ? { phrases: true, negation: true, site: true }
    : provider === "duckduckgo" ? { ...GOOGLE_QUERY_SYNTAX, dateRange: false } : GOOGLE_QUERY_SYNTAX;
  const parsed = parseSearchQuery(query);
  query = formatScraperQuery(query, parsed, syntax);
  const target = scraperUrl(provider, query, count);
  let page: { html: string; url: string; status: number };
  if (provider === "duckduckgo") {
    const form = new URLSearchParams({ q: query, kl: localeToKl(parsed.lang) ?? "us-en", b: "" });
    page = await getHtml(provider, target.url, ports, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", referer: target.url }, body: form.toString(),
    });
  } else if (provider === "startpage") {
    const homeUrl = "https://www.startpage.com/";
    let formInputs: Record<string, string> | undefined;
    try {
      const home = await getHtml(provider, homeUrl, ports);
      const $ = load(home.html);
      const form = $('form[action="/sp/search"]').first();
      const inputs: Record<string, string> = {};
      form.find('input[type="hidden"]').each((_index, element) => {
        const input = $(element);
        const name = input.attr("name");
        if (name) inputs[name] = input.attr("value") ?? "";
      });
      if (inputs.sc) formInputs = inputs;
    } catch { /* A tokenless GET is the documented fallback. */ }
    if (formInputs) {
      const form = new URLSearchParams(formInputs);
      form.set("query", query);
      page = await getHtml(provider, "https://www.startpage.com/sp/search", ports, {
        method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", referer: homeUrl }, body: form.toString(),
      });
    } else {
      const url = new URL(target.url);
      url.searchParams.set("query", query);
      page = await getHtml(provider, url.href, ports, { headers: { referer: homeUrl } }, homeUrl);
    }
  } else {
    page = await getHtml(provider, target.url, ports, { headers: { referer: target.home ?? target.url } }, target.home);
  }
  if (page.status < 200 || page.status >= 300) {
    throw new WebResearchError(`${provider} search returned HTTP ${page.status}`, provider, page.status);
  }
  const sources = parseScraperResults(provider, page.html, page.url, count);
  if (!sources.length && hasSearchChallenge(provider, page.status, page.url, page.html)) {
    throw new WebResearchError(`${provider} returned a search challenge`, provider, 429);
  }
  return sources;
}

/** Query directives remain mapped to each pinned provider's native syntax/parameters. */
function apiQuery(provider: WebSearchProvider, raw: string) {
  const parsed = parseSearchQuery(raw);
  const body: Record<string, unknown> = {};
  const params: Record<string, string> = {};
  const headers: Record<string, string> = {};
  if (!parsed.hasDirectives) return { query: raw, mcpQuery: raw, body, params, headers };
  const hosts = (sites: string[]) => [...new Set(sites.map(site => site.split("/", 1)[0]!))];
  const include = hosts(parsed.sites);
  const exclude = hosts(parsed.excludedSites);
  const basic: QuerySyntax = { phrases: true, negation: true };
  const bing: QuerySyntax = { ...basic, site: true, inTitle: true, inUrl: true, filetype: true };
  let syntax: QuerySyntax = GOOGLE_QUERY_SYNTAX;
  let mcpQuery: string | undefined;
  if (provider === "brave") {
    syntax = { ...GOOGLE_QUERY_SYNTAX, dateRange: false };
    if (parsed.after || parsed.before) params.freshness = `${parsed.after ?? "1970-01-01"}to${parsed.before ?? new Date().toISOString().slice(0, 10)}`;
  } else if (provider === "tavily" || provider === "exa") {
    syntax = provider === "exa" ? { phrases: true } : basic;
    if (include.length) body[provider === "exa" ? "includeDomains" : "include_domains"] = include;
    if (exclude.length) body[provider === "exa" ? "excludeDomains" : "exclude_domains"] = exclude;
    if (parsed.after) body[provider === "exa" ? "startPublishedDate" : "start_date"] = parsed.after;
    if (parsed.before) body[provider === "exa" ? "endPublishedDate" : "end_date"] = parsed.before;
    if (provider === "exa") mcpQuery = [formatQuery(parsed, syntax), ...include.map(site => `site:${site}`),
      ...exclude.map(site => `-site:${site}`), ...(parsed.after ? [`after:${parsed.after}`] : []),
      ...(parsed.before ? [`before:${parsed.before}`] : [])].join(" ");
  } else if (provider === "jina") {
    const site = parsed.sites.length === 1 ? include[0] : undefined;
    syntax = { ...bing, site: !site };
    if (site) headers["X-Site"] = site;
  } else if (provider === "firecrawl") {
    if (parsed.after || parsed.before) {
      syntax = { ...GOOGLE_QUERY_SYNTAX, dateRange: false };
      const googleDate = (value: string) => { const [year, month, day] = value.split("-"); return `${month}/${day}/${year}`; };
      body.tbs = ["cdr:1", ...(parsed.after ? [`cd_min:${googleDate(parsed.after)}`] : []),
        ...(parsed.before ? [`cd_max:${googleDate(parsed.before)}`] : [])].join(",");
    }
  } else if (provider === "parallel") {
    syntax = { ...basic, or: true };
    const policy: Record<string, unknown> = {};
    if (include.length) policy.include_domains = include;
    else if (exclude.length) policy.exclude_domains = exclude;
    if (parsed.after) policy.after_date = parsed.after;
    if (Object.keys(policy).length) body.source_policy = policy;
    mcpQuery = formatQuery(parsed, { ...syntax, site: true, dateRange: true });
  } else if (provider === "kimi" || provider === "zai") syntax = bing;
  else if (provider === "tinyfish") {
    syntax = { ...basic, filetype: true };
    if (include.length) params.include_domains = include.join(",");
    if (exclude.length) params.exclude_domains = exclude.join(",");
    const locale = parsed.lang ? /^([a-z]{2})(?:[-_]([a-z]{2}))?(?:[-_]|$)/.exec(parsed.lang.toLowerCase()) : null;
    if (locale) { params.language = locale[1]!; if (locale[2]) params.location = locale[2].toUpperCase(); }
  } else if (provider === "synthetic" || provider === "ollama") syntax = { ...basic, site: true };
  const query = provider === "searxng" ? formatScraperQuery(raw, parsed) : formatQuery(parsed, syntax);
  return { query, mcpQuery: mcpQuery ?? query, body, params, headers };
}

async function searchApi(provider: Exclude<WebSearchProvider, "public" | "duckduckgo" | "startpage" | "google" | "ecosia" | "mojeek">, query: string, count: number, ports: WebResearchPorts): Promise<WebSearchResponse> {
  const directives = apiQuery(provider, query);
  query = directives.query;
  const key = ports.apiKey?.trim();
  const signal = withDeadline(ports.signal);
  const fetcher = ports.fetch;
  let url = "";
  let init: RequestInit = { signal };
  let allowKeyless = false;
  let payload: unknown;
  let responseHeaders: Headers | undefined;
  switch (provider) {
    case "brave":
      if (!key) throw new WebResearchError("Brave API credential is missing", provider);
      {
        const searchUrl = new URL("https://api.search.brave.com/res/v1/web/search");
        searchUrl.searchParams.set("q", query); searchUrl.searchParams.set("count", String(count));
        searchUrl.searchParams.set("extra_snippets", "true"); searchUrl.searchParams.set("text_decorations", "false");
        searchUrl.searchParams.set("safesearch", "moderate");
        url = searchUrl.href;
      }
      init.headers = { "X-Subscription-Token": key, Accept: "application/json" };
      break;
    case "tavily":
      if (!key) throw new WebResearchError("Tavily API credential is missing", provider);
      url = "https://api.tavily.com/search";
      init = { method: "POST", headers: { Authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ query, search_depth: "basic", max_results: count, include_answer: "advanced", include_raw_content: false }), signal };
      break;
    case "exa":
      if (!key) {
        const result = await fetchMcpSources("exa", "https://mcp.exa.ai/mcp?tools=web_search_exa", "tools/call",
          { name: "web_search_exa", arguments: { query: directives.mcpQuery, numResults: count } }, ports, { "x-exa-source": "oh-my-pi" });
        return { provider, sources: result.sources, ...(result.requestId ? { requestId: result.requestId } : {}), authMode: "keyless" };
      }
      url = "https://api.exa.ai/search";
      init = { method: "POST", headers: { "x-api-key": key, "content-type": "application/json" },
        body: JSON.stringify({ query, numResults: count, type: "auto", contents: { summary: { query } } }), signal };
      break;
    case "jina":
      if (!key) throw new WebResearchError("Jina API credential is missing", provider);
      url = `https://s.jina.ai/${encodeURIComponent(query)}`;
      {
        const searchUrl = new URL(`https://s.jina.ai/${encodeURIComponent(query)}`);
        searchUrl.searchParams.set("count", String(count));
        url = searchUrl.href;
      }
      init.headers = { Authorization: `Bearer ${key}`, Accept: "application/json", "X-Respond-With": "no-content", "X-Retain-Images": "none" };
      break;
    case "kagi":
      if (!key) throw new WebResearchError("Kagi API credential is missing", provider);
      url = "https://kagi.com/api/v1/search";
      init = { method: "POST", headers: { Authorization: `Bot ${key}`, "content-type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ query, workflow: "search", limit: count }), signal };
      break;
    case "firecrawl":
      allowKeyless = true;
      url = `${(ports.firecrawlEndpoint ?? "https://api.firecrawl.dev/v1").replace(/\/$/, "")}/search`;
      init = { method: "POST", headers: { "content-type": "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) },
        body: JSON.stringify({ query, limit: count, sources: [{ type: "web" }] }), signal };
      break;
    case "parallel":
      if (!key) {
        const result = await fetchMcpSources("parallel", "https://search.parallel.ai/mcp", "tools/call",
          { name: "web_search", arguments: { objective: query, search_queries: [directives.mcpQuery] } }, ports);
        return { provider, sources: result.sources.slice(0, count), ...(result.requestId ? { requestId: result.requestId } : {}), authMode: "keyless" };
      }
      url = "https://api.parallel.ai/v1beta/search";
      init = { method: "POST", headers: { "x-api-key": key, "parallel-beta": "search-extract-2025-10-10", "content-type": "application/json" },
        body: JSON.stringify({ objective: query, search_queries: [query], mode: "fast", excerpts: { max_chars_per_result: 10_000 } }), signal };
      break;
    case "zai":
      if (!key) throw new WebResearchError("Z.AI API credential is missing", provider);
      payload = await fetchZaiTool(ports, key, query, count);
      break;
    case "kimi":
      if (!key) throw new WebResearchError("Kimi Code credential is missing", provider);
      url = "https://api.kimi.com/coding/v1/search";
      init = { method: "POST", headers: { Authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ text_query: query, limit: count, enable_page_crawling: false, timeout_seconds: 30 }), signal };
      break;
    case "tinyfish":
      if (!key) throw new WebResearchError("TinyFish API credential is missing", provider);
      {
        const searchUrl = new URL("https://api.search.tinyfish.ai");
        searchUrl.searchParams.set("query", query); searchUrl.searchParams.set("num_results", String(count));
        url = searchUrl.href;
      }
      init.headers = { "X-API-Key": key, Accept: "application/json" };
      break;
    case "synthetic":
      if (!key) throw new WebResearchError("Synthetic API credential is missing", provider);
      url = "https://api.synthetic.new/v2/search";
      init = { method: "POST", headers: { Authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ query }), signal };
      break;
    case "ollama":
      if (!key) throw new WebResearchError("Ollama Cloud API credential is missing", provider);
      url = "https://ollama.com/api/web_search";
      init = { method: "POST", headers: { Authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ query, max_results: count }), signal };
      break;
    case "searxng":
      if (!ports.searxngEndpoint) throw new WebResearchError("SearXNG endpoint is not configured", provider);
      url = `${ports.searxngEndpoint.replace(/\/$/, "")}/search?q=${encodeURIComponent(query)}&format=json&pageno=1`;
      if (key) init.headers = { Authorization: `Bearer ${key}`, Accept: "application/json" };
      break;
  }
  if (provider !== "zai") {
    if (Object.keys(directives.params).length) {
      const target = new URL(url);
      for (const [name, value] of Object.entries(directives.params)) target.searchParams.set(name, value);
      url = target.href;
    }
    if (Object.keys(directives.headers).length) init.headers = { ...Object.fromEntries(new Headers(init.headers)), ...directives.headers };
    if (Object.keys(directives.body).length && typeof init.body === "string") {
      init.body = JSON.stringify({ ...JSON.parse(init.body), ...directives.body });
    }
    const response = await fetcher(url, init);
    responseHeaders = response.headers;
    payload = await readJson(response, provider);
  }
  if (provider === "firecrawl" && asRecord(payload)?.success === false) {
    throw new WebResearchError(textField(asRecord(payload) ?? {}, "error") ?? "Firecrawl request failed", provider);
  }
  if (provider === "zai" && asRecord(payload)?.isError === true) {
    const content = Array.isArray(asRecord(payload)?.content) ? asRecord(payload)!.content as unknown[] : [];
    const message = content.map(item => textField(asRecord(item) ?? {}, "text")).find(Boolean);
    throw new WebResearchError(message ?? "Z.AI MCP tool call failed", provider);
  }
  const kagi = provider === "kagi" ? parseKagi(payload, count) : undefined;
  const sources = provider === "kagi" ? kagi!.sources : collectSources(payload, count);
  let zaiAnswer: string | undefined;
  let zaiRequestId: string | undefined;
  if (provider === "zai") {
    const zaiRoot = asRecord(payload);
    const structured = asRecord(zaiRoot?.structuredContent);
    zaiRequestId = textField(structured ?? {}, "requestId", "request_id", "search_id", "id");
    const content = Array.isArray(zaiRoot?.content) ? zaiRoot.content : [];
    for (const item of content) {
      const text = textField(asRecord(item) ?? {}, "text");
      if (!text) continue;
      try {
        let decoded: unknown = JSON.parse(text);
        if (typeof decoded === "string") decoded = JSON.parse(decoded) as unknown;
        const decodedRoot = asRecord(decoded);
        zaiRequestId ??= textField(decodedRoot ?? {}, "requestId", "request_id", "search_id", "id");
        sources.push(...collectSources(decoded, count));
      } catch { zaiAnswer ??= text; }
    }
  }
  if (!sources.length && !allowKeyless) {
    const content = asRecord(payload)?.content;
    if (Array.isArray(content)) {
      for (const item of content) {
        const text = textField(asRecord(item) ?? {}, "text");
        if (text) {
          try { sources.push(...collectSources(JSON.parse(text) as unknown, count)); } catch { /* Try another block. */ }
        }
      }
    }
  }
  if (!sources.length) {
    const raw = asRecord(payload);
    if (hasRecognizedResultShape(provider, payload)) {
      return { provider, sources, ...(textField(raw ?? {}, "requestId", "id") ? { requestId: textField(raw ?? {}, "requestId", "id") } : {}), ...(key ? { authMode: "api_key" } : {}) };
    }
    throw new WebResearchError(`${provider}: search returned no recognized result payload`, provider, 502);
  }
  const root = asRecord(payload);
  const answer = textField(root ?? {}, "answer") ?? kagi?.answer ?? zaiAnswer;
  const exaSummaries = provider === "exa" ? sources.map(source => source.snippet).filter((value): value is string => Boolean(value)).slice(0, 3) : [];
  const finalAnswer = answer ?? (exaSummaries.length ? exaSummaries.join("\n\n") : undefined);
  return { provider, sources: sources.slice(0, count),
    ...(textField(root ?? {}, "requestId", "request_id", "search_id", "id") ? { requestId: textField(root ?? {}, "requestId", "request_id", "search_id", "id") } : {}),
    ...(zaiRequestId ? { requestId: zaiRequestId } : {}),
    ...(kagi?.requestId ? { requestId: kagi.requestId } : {}),
    ...(kagi?.relatedQuestions ? { relatedQuestions: kagi.relatedQuestions } : {}),
    ...(provider === "brave" && (responseHeaders?.get("x-request-id") || responseHeaders?.get("request-id"))
      ? { requestId: responseHeaders.get("x-request-id") ?? responseHeaders.get("request-id") ?? undefined } : {}),
    ...(finalAnswer ? { answer: finalAnswer } : {}),
    ...(key ? { authMode: "api_key" } : { authMode: "keyless" }) };
}

function canonicalUrl(value: string): string {
  try {
    const url = new URL(value);
    url.hash = "";
    url.hostname = url.hostname.toLowerCase().replace(/^www\./, "");
    if (url.pathname.length > 1) url.pathname = url.pathname.replace(/\/$/, "");
    return `${url.hostname}${url.pathname}${url.search}`;
  } catch { return value; }
}

async function searchOne(provider: WebSearchProvider, query: string, count: number, ports: WebResearchPorts): Promise<WebSearchResponse> {
  if (["duckduckgo", "startpage", "google", "ecosia", "mojeek"].includes(provider)) {
    const sources = await searchScraper(provider as "duckduckgo" | "startpage" | "google" | "ecosia" | "mojeek", query, count, ports);
    if (!sources.length && ["google", "ecosia", "mojeek"].includes(provider) && !ports.renderSearchPage) {
      throw new WebResearchError(`${provider}: browser fallback unavailable; search page returned no results`, provider, 503);
    }
    return { provider, sources, authMode: "keyless" };
  }
  return searchApi(provider as Exclude<WebSearchProvider, "public" | "duckduckgo" | "startpage" | "google" | "ecosia" | "mojeek">, query, count, ports);
}

async function searchPublic(query: string, count: number, ports: WebResearchPorts): Promise<WebSearchResponse> {
  const engines: WebSearchProvider[] = ["startpage", "google", "duckduckgo", "ecosia", "mojeek"];
  const stragglers = new AbortController();
  const enginePorts = (signal: AbortSignal): WebResearchPorts => ({ ...ports, signal });
  const signal = AbortSignal.any([ports.signal, stragglers.signal]);
  const responses: Array<WebSearchResponse | undefined> = new Array(engines.length);
  const errors: unknown[] = [];
  let successes = 0;
  let firstSuccessResolve!: () => void;
  const firstSuccess = new Promise<void>(resolve => { firstSuccessResolve = resolve; });
  const all = Promise.all(engines.map(async (provider, index) => {
    try {
      responses[index] = await searchOne(provider, query, count, enginePorts(AbortSignal.any([signal, AbortSignal.timeout(30_000)])));
      successes++;
      firstSuccessResolve();
    } catch (error) { errors.push(error); }
  }));
  let softTimerId: ReturnType<typeof setTimeout> | undefined;
  const softTimer = new Promise<void>(resolve => { softTimerId = setTimeout(resolve, 5_000); });
  await Promise.race([all, softTimer]);
  if (softTimerId) clearTimeout(softTimerId);
  let hardTimerId: ReturnType<typeof setTimeout> | undefined;
  if (!successes && errors.length < engines.length) {
    const remaining = new Promise<void>(resolve => { hardTimerId = setTimeout(resolve, 25_000); });
    await Promise.race([all, firstSuccess, remaining]);
  }
  if (hardTimerId) clearTimeout(hardTimerId);
  stragglers.abort();
  const merged = new Map<string, { source: WebSearchSource; engines: number; bestRank: number; order: number }>();
  for (const response of responses) {
    if (!response) continue;
    response.sources.forEach((source, rank) => {
      const key = canonicalUrl(source.url);
      const existing = merged.get(key);
      if (!existing) merged.set(key, { source: { ...source }, engines: 1, bestRank: rank, order: merged.size });
      else {
        existing.engines++;
        if (rank < existing.bestRank) {
          existing.bestRank = rank;
          existing.source.title = source.title;
          existing.source.url = source.url;
        }
        if ((source.snippet?.length ?? 0) > (existing.source.snippet?.length ?? 0)) existing.source.snippet = source.snippet;
        existing.source.publishedDate ??= source.publishedDate;
      }
    });
  }
  if (!merged.size && errors.length === engines.length) {
    throw new WebResearchError(`All public engines failed: ${errors.map(error => error instanceof Error ? error.message : String(error)).join("; ")}`, "public", 503);
  }
  const sources = [...merged.values()].sort((a, b) => b.engines - a.engines || a.bestRank - b.bestRank || a.order - b.order)
    .slice(0, count).map(item => item.source);
  return { provider: "public", sources, authMode: "keyless" };
}

export async function searchWeb(
  request: { provider: string; query: string; count?: number; apiKey?: string },
  ports: Omit<WebResearchPorts, "apiKey" | "credentialProvider"> & Partial<Pick<WebResearchPorts, "apiKey" | "credentialProvider">>,
): Promise<WebSearchResponse> {
  if (!(WEB_SEARCH_PROVIDERS as readonly string[]).includes(request.provider)) {
    throw new WebResearchError("Unsupported native search provider; model search requires billing integration", request.provider);
  }
  const provider = request.provider as WebSearchProvider;
  const count = countValue(request.count);
  const apiKey = request.apiKey?.trim() || ports.apiKey;
  const credentialProvider = ({ ollama: "ollama-cloud", kimi: "kimi-code" } as Record<string, string>)[provider] ?? provider;
  const runtime: WebResearchPorts = { ...ports, ...(apiKey ? { apiKey } : {}), credentialProvider };
  runtime.signal.throwIfAborted();
  const result = provider === "public" ? await searchPublic(request.query, count, runtime)
    : await searchOne(provider, request.query, count, runtime);
  const filtered = applyQueryConstraints(result.sources, parseSearchQuery(request.query));
  return { ...result, sources: filtered.sources.slice(0, count), ...(filtered.dropped.length
    ? { constraintNotes: filtered.dropped.map(label => `no results matched \`${label}\`; the constraint was relaxed`) } : {}) };
}

export function renderSearchResult(response: WebSearchResponse, query: string): string {
  const lines = [`Web search results for: ${query}`, `Provider: ${response.provider}`];
  if (response.answer) lines.push("", response.answer);
  if (response.constraintNotes?.length) lines.push("", ...response.constraintNotes);
  response.sources.forEach((source, index) => {
    lines.push("", `${index + 1}. ${source.title}`, `   ${source.url}`);
    if (source.snippet) lines.push(`   ${source.snippet}`);
  });
  if (!response.sources.length) lines.push("", "No results found.");
  return lines.join("\n");
}

export function searchHtmlToSources($: CheerioAPI, provider: string, html: string, baseUrl: string, count: number): WebSearchSource[] {
  return parseScraperResults(provider, html, baseUrl, count);
}

export const defaultBrowserRenderer = renderNativeSearchPage;
