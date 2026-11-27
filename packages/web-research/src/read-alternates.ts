// Existing OMP URL fallback selection, moved without changing candidate rules.
// Upstream MIT attribution: THIRD_PARTY_NOTICES.md.
import * as path from "node:path";
import { looksLikeHtml } from "./scrapers/types.js";

const CONVERTIBLE_EXTENSIONS = new Set([".pdf", ".docx", ".pptx", ".xlsx", ".epub"]);

export interface AlternativePage {
  ok: boolean;
  content: string;
  contentType: string;
}

export interface AlternativePorts {
  signal: AbortSignal;
  loadPage(url: string, options?: { headers?: Record<string, string>; timeoutMs?: number }): Promise<AlternativePage>;
}

export interface ReadAlternative {
  content: string;
  contentType: string;
  method: string;
  note: string;
}

async function loadAlternative(url: string, ports: AlternativePorts,
  options?: { headers?: Record<string, string>; timeoutMs?: number }): Promise<AlternativePage> {
  ports.signal.throwIfAborted();
  try {
    const result = await ports.loadPage(url, options);
    ports.signal.throwIfAborted();
    return result;
  } catch (error) {
    ports.signal.throwIfAborted();
    return { ok: false, content: "", contentType: "" };
  }
}

/** Same order as the existing reader: explicit markdown, URL.md, Accept, then feeds. */
export async function tryHtmlAlternates(html: string, finalUrl: string, ports: AlternativePorts & {
  originalUrl?: string;
  parseFeed(content: string): string | undefined | Promise<string | undefined>;
}): Promise<ReadAlternative | null> {
  const alternates = parseAlternateLinks(html, finalUrl);
  const markdownAlt = alternates.find(alt => alt.endsWith(".md") || alt.includes("markdown"));
  if (markdownAlt) {
    const url = new URL(markdownAlt, finalUrl).href;
    const result = await loadAlternative(url, ports);
    if (result.ok && result.content.trim().length > 100 && !looksLikeHtml(result.content)) {
      return { content: result.content, contentType: "text/markdown", method: "alternate-markdown",
        note: `Used markdown alternate: ${url}` };
    }
  }
  const parsed = new URL(finalUrl);
  const suffix = parsed.pathname.endsWith("/") ? `${parsed.pathname}index.html.md` : `${parsed.pathname}.md`;
  const md = await loadAlternative(`${parsed.origin}${suffix}`, ports);
  if (md.ok && md.content.trim().length > 100 && !looksLikeHtml(md.content)) {
    return { content: md.content, contentType: "text/markdown", method: "md-suffix", note: "Found .md suffix version" };
  }
  const negotiated = await loadAlternative(ports.originalUrl ?? finalUrl, ports,
    { headers: { Accept: "text/markdown, text/plain;q=0.9, text/html;q=0.8" } });
  const mime = negotiated.contentType.split(";")[0]!.trim().toLowerCase();
  if (negotiated.ok && (mime.includes("markdown") || mime === "text/plain") && !looksLikeHtml(negotiated.content)) {
    return { content: negotiated.content, contentType: mime, method: "content-negotiation",
      note: `Content negotiation returned ${negotiated.contentType}` };
  }
  for (const alternate of alternates.filter(alt => !alt.endsWith(".md") && !alt.includes("markdown")).slice(0, 2)) {
    const url = new URL(alternate, finalUrl).href;
    const feed = await loadAlternative(url, ports);
    if (feed.ok && feed.content.trim().length > 200) {
      const content = await ports.parseFeed(feed.content) ?? feed.content;
      return { content, contentType: "application/feed", method: "alternate-feed",
        note: `Used feed alternate: ${url}` };
    }
  }
  return null;
}

/** Caller only probes these after HTML conversion fails or yields a navigation/JS shell. */
export async function tryLlmFallback(url: string, ports: AlternativePorts): Promise<ReadAlternative | null> {
  for (const endpoint of buildLlmEndpointCandidates(url)) {
    const result = await loadAlternative(endpoint, ports, { timeoutMs: 5_000 });
    if (result.ok && result.content.trim().length > 100 && !looksLikeHtml(result.content)) {
      return { content: result.content, contentType: "text/plain", method: "llms.txt",
        note: `Used llms.txt fallback: ${endpoint}` };
    }
  }
  return null;
}


export function buildLlmEndpointCandidates(url: string): string[] {
	try {
		const parsed = new URL(url);
		if (parsed.pathname === "/") {
			return [`${parsed.origin}/.well-known/llms.txt`, `${parsed.origin}/llms.txt`, `${parsed.origin}/llms.md`];
		}

		const trimmedPath = parsed.pathname.replace(/\/+$/, "");
		const segments = trimmedPath.split("/").filter(Boolean);
		const scopeDepth = parsed.pathname.endsWith("/") ? segments.length : Math.max(segments.length - 1, 1);
		const endpoints: string[] = [];

		for (let depth = scopeDepth; depth >= 1; depth--) {
			const scope = `/${segments.slice(0, depth).join("/")}/`;
			endpoints.push(`${parsed.origin}${scope}llms.txt`, `${parsed.origin}${scope}llms.md`);
		}

		return endpoints;
	} catch {
		return [];
	}
}

function getHtmlAttribute(tag: string, attribute: string): string | null {
	const pattern = new RegExp(`\\b${attribute}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>]+))`, "i");
	const match = tag.match(pattern);
	if (!match) return null;
	return (match[1] ?? match[2] ?? match[3] ?? "").trim();
}

function extractHeadHtml(html: string): string {
	const SCAN_LIMIT = 256 * 1024;
	const window = html.length > SCAN_LIMIT ? html.slice(0, SCAN_LIMIT) : html;
	const headStart = window.search(/<head[\s>]/i);
	if (headStart === -1) {
		return html.slice(0, 32 * 1024);
	}

	const headTagEnd = html.indexOf(">", headStart);
	if (headTagEnd === -1 || headTagEnd - headStart > 4096) {
		return html.slice(headStart, headStart + 32 * 1024);
	}

	const tail = html.slice(headTagEnd + 1, headTagEnd + 1 + 128 * 1024);
	const relativeEnd = tail.search(/<\/head\s*>/i);
	if (relativeEnd === -1) {
		// No close tag inside the scanned window: the head may legitimately
		// run longer, so return everything scanned rather than shrinking to
		// the first 32 KiB and dropping valid alternate links.
		return html.slice(headStart, headTagEnd + 1 + tail.length);
	}
	return html.slice(headStart, headTagEnd + 1 + relativeEnd + 7);
}

export function parseAlternateLinks(html: string, pageUrl: string): string[] {
	const links: string[] = [];

	try {
		const pagePath = new URL(pageUrl).pathname;
		const headHtml = extractHeadHtml(html);
		const linkTags = headHtml.match(/<link\b[^>]*>/gi) ?? [];

		for (const tag of linkTags) {
			const rel = getHtmlAttribute(tag, "rel")?.toLowerCase() ?? "";
			const relTokens = rel.split(/\s+/).filter(Boolean);
			if (!relTokens.includes("alternate")) continue;

			const href = getHtmlAttribute(tag, "href");
			const type = getHtmlAttribute(tag, "type")?.toLowerCase() ?? "";
			if (!href) continue;

			// Skip site-wide feeds
			if (
				href.includes("RecentChanges") ||
				href.includes("Special:") ||
				href.includes("/feed/") ||
				href.includes("action=feed")
			) {
				continue;
			}

			if (type.includes("markdown")) {
				links.push(href);
			} else if (
				(type.includes("rss") || type.includes("atom") || type.includes("feed")) &&
				(href.includes(pagePath) || href.includes("comments"))
			) {
				links.push(href);
			}
		}
	} catch {}

	return links;
}

export function extractDocumentLinks(html: string, baseUrl: string): string[] {
	const links: string[] = [];
	const seen = new Set<string>();

	try {
		const anchorTags = html.slice(0, 512 * 1024).match(/<a\b[^>]*>/gi) ?? [];
		for (const tag of anchorTags) {
			const href = getHtmlAttribute(tag, "href");
			if (!href) continue;

			const ext = path.extname(href).toLowerCase();
			if (!CONVERTIBLE_EXTENSIONS.has(ext)) continue;

			const resolved = href.startsWith("http") ? href : new URL(href, baseUrl).href;
			if (seen.has(resolved)) continue;
			seen.add(resolved);
			links.push(resolved);
			if (links.length >= 20) break;
		}
	} catch {}

	return links;
}

export function isLowQualityOutput(content: string): boolean {
	const lower = content.toLowerCase();

	// JS-gated indicators
	const jsGated = [
		"enable javascript",
		"javascript required",
		"turn on javascript",
		"please enable javascript",
		"browser not supported",
	];
	if (content.length < 1024 && jsGated.some(t => lower.includes(t))) {
		return true;
	}

	// Mostly navigation (high link/menu density)
	const lines = content.split("\n").filter(l => l.trim());
	const shortLines = lines.filter(l => l.trim().length < 40);
	if (lines.length > 10 && shortLines.length / lines.length > 0.7) {
		return true;
	}

	return false;
}
