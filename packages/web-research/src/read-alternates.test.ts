import { describe, expect, it, vi } from "vitest";
import { buildLlmEndpointCandidates, extractDocumentLinks, isLowQualityOutput, parseAlternateLinks,
  tryHtmlAlternates, tryLlmFallback, type AlternativePage } from "./read-alternates.js";

const missing: AlternativePage = { ok: false, content: "", contentType: "" };
const markdown = "# Source documentation\n" + "A complete reusable explanation. ".repeat(8);
const signal = () => new AbortController().signal;

describe("existing reader alternate paths", () => {
  it("prefers explicit markdown without probing unrelated fallbacks", async () => {
    const loadPage = vi.fn(async () => ({ ok: true, content: markdown, contentType: "text/plain" }));
    const result = await tryHtmlAlternates('<head><link REL="alternate" TYPE="text/markdown" HREF="/guide.md"></head>',
      "https://docs.example/guide", { signal: signal(), loadPage, parseFeed: () => undefined });
    expect(result?.method).toBe("alternate-markdown");
    expect(result?.content).toBe(markdown);
    expect(loadPage.mock.calls).toEqual([["https://docs.example/guide.md", undefined]]);
  });

  it("keeps suffix and original-URL content-negotiation ordering", async () => {
    const loadPage = vi.fn(async (_url: string, options?: { headers?: Record<string, string> }) =>
      options?.headers ? { ok: true, content: markdown, contentType: "text/plain; charset=utf-8" } : missing);
    const result = await tryHtmlAlternates("<html>shell</html>", "https://docs.example/guide/",
      { signal: signal(), originalUrl: "https://docs.example/redirect", loadPage, parseFeed: () => undefined });
    expect(result?.method).toBe("content-negotiation");
    expect(loadPage.mock.calls.map(([url]) => url)).toEqual([
      "https://docs.example/guide/index.html.md", "https://docs.example/redirect",
    ]);
  });

  it("retains page feeds and excludes unrelated site-wide feeds", async () => {
    const html = '<head><link rel="alternate" type="application/rss+xml" href="/feed/global">'
      + '<link rel="alternate" type="application/rss+xml" href="/comments.rss"></head>';
    expect(parseAlternateLinks(html, "https://docs.example/post")).toEqual(["/comments.rss"]);
    const feed = `<rss>${"article ".repeat(40)}</rss>`;
    const loadPage = vi.fn(async (url: string) => url.endsWith(".rss")
      ? { ok: true, content: feed, contentType: "application/rss+xml" } : missing);
    const parseFeed = vi.fn(() => "# Article comments");
    expect((await tryHtmlAlternates(html, "https://docs.example/post", { signal: signal(), loadPage, parseFeed }))?.method)
      .toBe("alternate-feed");
    expect(parseFeed).toHaveBeenCalledWith(feed);
    expect((await tryHtmlAlternates(html, "https://docs.example/post", {
      signal: signal(), loadPage, parseFeed: () => undefined,
    }))?.content).toBe(feed);
  });

  it("uses scoped llms endpoints and limits each probe", async () => {
    expect(buildLlmEndpointCandidates("https://docs.example/a/b/page")).toEqual([
      "https://docs.example/a/b/llms.txt", "https://docs.example/a/b/llms.md",
      "https://docs.example/a/llms.txt", "https://docs.example/a/llms.md",
    ]);
    const loadPage = vi.fn(async (url: string) => url.endsWith("llms.md")
      ? { ok: true, content: markdown, contentType: "text/markdown" } : missing);
    expect((await tryLlmFallback("https://docs.example/a/b/page", { signal: signal(), loadPage }))?.method).toBe("llms.txt");
    expect(loadPage.mock.calls).toHaveLength(2);
    expect(loadPage).toHaveBeenCalledWith("https://docs.example/a/b/llms.txt", { timeoutMs: 5000 });
  });

  it("retains linked-document selection and low-quality shell detection", () => {
    expect(extractDocumentLinks('<a href="/file.pdf">PDF</a><a href="/file.pdf">duplicate</a><a href="notes.docx">Doc</a>',
      "https://docs.example/a/")).toEqual(["https://docs.example/file.pdf", "https://docs.example/a/notes.docx"]);
    expect(isLowQualityOutput("Please enable JavaScript to view this page")).toBe(true);
    expect(isLowQualityOutput(markdown)).toBe(false);
  });

  it("continues after optional fetch failures but propagates caller cancellation", async () => {
    const controller = new AbortController();
    const loadPage = vi.fn(async () => { controller.abort(new Error("user cancelled")); throw new Error("network aborted"); });
    await expect(tryLlmFallback("https://docs.example/a", { signal: controller.signal, loadPage })).rejects.toThrow("user cancelled");
    expect(loadPage).toHaveBeenCalledTimes(1);
    await expect(tryLlmFallback("https://docs.example/a", {
      signal: signal(), loadPage: async () => { throw new Error("unavailable"); },
    })).resolves.toBeNull();
  });
});
