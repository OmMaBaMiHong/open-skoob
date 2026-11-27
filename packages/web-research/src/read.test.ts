import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { beforeEach, describe, expect, it, vi } from "vitest";
import JSZip from "jszip";
import sharp from "sharp";
import { handleSpecialUrl } from "./scrapers/index.js";
import { isLowQualityOutput } from "./read-alternates.js";
import { convertHtmlToMarkdown } from "./native.js";
import { readWeb } from "./read.js";

vi.mock("./scrapers/index.js", () => ({ handleSpecialUrl: vi.fn(async () => null) }));

function ports(response: Response | ((input: string, init?: RequestInit) => Promise<Response> | Response)) {
  return {
    signal: new AbortController().signal,
    fetch: async (input: string | URL, init?: RequestInit) => typeof response === "function"
      ? response(String(input), init)
      : response,
  };
}

beforeEach(() => {
  vi.mocked(handleSpecialUrl).mockReset().mockResolvedValue(null);
});

function pdfFixture(text = "Hello from PDF"): Uint8Array {
  const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ];
  let document = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(document, "latin1"));
    document += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefOffset = Buffer.byteLength(document, "latin1");
  document += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  document += offsets.map(offset => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  document += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;
  return new Uint8Array(Buffer.from(document, "latin1"));
}

async function docxFixture(): Promise<Buffer> {
  const zip = new JSZip();
  zip.file("word/document.xml", '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Hello DOCX</w:t></w:r></w:p></w:body></w:document>');
  return zip.generateAsync({ type: "nodebuffer" });
}

async function epubFixture(): Promise<Buffer> {
  const zip = new JSZip();
  zip.file("META-INF/container.xml", '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
  zip.file("OEBPS/content.opf", '<package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/"><metadata><dc:title>Fixture EPUB</dc:title></metadata><manifest><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="chapter"/></spine></package>');
  zip.file("OEBPS/chapter.xhtml", "<html><body><h1>Chapter title</h1><p>EPUB chapter text.</p></body></html>");
  return zip.generateAsync({ type: "nodebuffer" });
}

async function xlsxFixture(): Promise<Buffer> {
  const zip = new JSZip();
  zip.file("xl/workbook.xml", '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Facts" sheetId="1" r:id="rId1"/></sheets></workbook>');
  zip.file("xl/_rels/workbook.xml.rels", '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>');
  zip.file("xl/sharedStrings.xml", '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>Name</t></si><si><t>Value</t></si><si><t>Hero</t></si><si><t>Known</t></si></sst>');
  zip.file("xl/worksheets/sheet1.xml", '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2" t="s"><v>3</v></c></row></sheetData></worksheet>');
  return zip.generateAsync({ type: "nodebuffer" });
}

async function pptxFixture(): Promise<Buffer> {
  const zip = new JSZip();
  zip.file("ppt/presentation.xml", '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="1" r:id="rId1"/></p:sldIdLst></p:presentation>');
  zip.file("ppt/_rels/presentation.xml.rels", '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="slides/slide1.xml"/></Relationships>');
  zip.file("ppt/slides/slide1.xml", '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Slide title</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:txBody><a:p><a:r><a:t>Slide body</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>');
  return zip.generateAsync({ type: "nodebuffer" });
}

function setTarChecksum(header: Buffer): void {
  header.fill(0x20, 148, 156);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
}

describe("in-process URL reader", () => {
  it("preserves native HTML conversion, table cell separators, code fences, and output metadata", async () => {
    const html = '<html><head><title>Evidence</title></head><body><nav>Ignore navigation</nav><main><h1>Evidence</h1><table><tr><th>Name</th><th>Value</th></tr><tr><td>Hero</td><td>Known</td></tr></table><pre><code>let fact = true;</code></pre></main></body></html>';
    const result = await readWeb("https://docs.example.test/evidence", ports(new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } })));
    const output = result.content[0];
    expect(output?.type).toBe("text");
    if (output?.type !== "text") throw new Error("Expected text read output");
    expect(output.text).toContain("URL: https://docs.example.test/evidence");
    expect(output.text).toContain("Content-Type: text/html");
    expect(output.text).toContain("Method: native");
    expect(output.text).toContain("| Name | Value |");
    expect(output.text).toContain("| Hero | Known |");
    expect(output.text).toContain("```\nlet fact = true;\n```");
    expect(output.text).not.toContain("Ignore navigation");
  });

  it("truncates at the established character limit and records truncation", async () => {
    const result = await readWeb("https://docs.example.test/long.txt", ports(new Response("x".repeat(500_010), { headers: { "content-type": "text/plain" } })));
    expect(result.details).toMatchObject({ truncated: true, method: "native" });
    expect(result.details).toMatchObject({ notes: [expect.stringContaining("500000 characters")] });
    expect((result.content[0] as { text: string }).text.length).toBeLessThan(500_200);
  });

  it("converts PDFs and returns the native extraction instead of decoding bytes", async () => {
    const result = await readWeb("https://docs.example.test/story.pdf", ports(new Response(pdfFixture(), { headers: { "content-type": "application/pdf" } })));
    expect(result.details).toMatchObject({ method: "markit", contentType: "application/pdf" });
    expect((result.content[0] as { text: string }).text).toContain("Hello from PDF");
  });

  it.each([
    ["guide.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", docxFixture, "Hello DOCX"],
    ["book.epub", "application/epub+zip", epubFixture, "EPUB chapter text."],
    ["facts.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", xlsxFixture, "| Hero | Known |"],
    ["slides.pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation", pptxFixture, "# Slide title"],
  ])("converts supported %s documents in process", async (filename, contentType, createFixture, expected) => {
    const bytes = await createFixture();
    const result = await readWeb(`https://docs.example.test/${filename}`, ports(new Response(bytes, { headers: { "content-type": contentType } })));
    expect(result.details).toMatchObject({ method: "markit" });
    expect((result.content[0] as { text: string }).text).toContain(expected);
  });

  it("reports unrecognized binary content without decoding it as text", async () => {
    const result = await readWeb("https://docs.example.test/file.bin", ports(
      new Response(new Uint8Array([0, 255, 1]), { headers: { "content-type": "application/octet-stream" } }),
    ));
    expect(result.details).toMatchObject({ method: "binary", contentType: "application/octet-stream" });
    expect((result.content[0] as { text: string }).text).toContain("Binary content");
    expect((result.content[0] as { text: string }).text).not.toContain("\u0000");
  });

  it("keeps plain text readable when the server labels it octet-stream", async () => {
    const result = await readWeb("https://docs.example.test/readme", ports(
      new Response("A plain UTF-8 response", { headers: { "content-type": "application/octet-stream" } }),
    ));
    expect(result.details).toMatchObject({ method: "native" });
    expect((result.content[0] as { text: string }).text).toContain("A plain UTF-8 response");
  });

  it("uses a longer linked document when the rendered HTML is mostly navigation", async () => {
    const paragraphs = Array.from({ length: 12 }, (_unused, index) => `<p>Section ${index}</p>`).join("\n");
    const html = `<html><body><main>${paragraphs}<a href="/full.pdf">Full article</a></main></body></html>`;
    expect(isLowQualityOutput(await convertHtmlToMarkdown(html))).toBe(true);
    const pdf = pdfFixture("Complete article content. ".repeat(30));
    const result = await readWeb("https://docs.example.test/article", ports(input => {
      if (input.endsWith("/article")) return new Response(html, { headers: { "content-type": "text/html" } });
      if (input.endsWith("/full.pdf")) return new Response(pdf, { headers: { "content-type": "application/pdf" } });
      return new Response("missing", { status: 404, headers: { "content-type": "text/plain" } });
    }));
    expect(result.details).toMatchObject({ method: "extracted-document", contentType: "application/document" });
    expect((result.content[0] as { text: string }).text).toContain("Complete article content.");
    expect((result.content[0] as { text: string }).text).toContain("Extracted and converted document");
  });

  it("uses explicit markdown alternates before converting the original HTML", async () => {
    const markdown = `# Alternate\n\n${"Source markdown text. ".repeat(8)}`;
    const result = await readWeb("https://docs.example.test/guide", ports(input => input.endsWith("/guide.md")
      ? new Response(markdown, { headers: { "content-type": "text/markdown" } })
      : new Response('<html><head><link rel="alternate" type="text/markdown" href="/guide.md"></head><body><p>HTML version</p></body></html>',
        { headers: { "content-type": "text/html" } })));
    expect(result.details).toMatchObject({ method: "alternate-markdown" });
    expect((result.content[0] as { text: string }).text).toContain("Source markdown text.");
    expect((result.content[0] as { text: string }).text).not.toContain("HTML version");
  });

  it("routes known special URLs through the request-scoped extractor first", async () => {
    vi.mocked(handleSpecialUrl).mockResolvedValueOnce({
      url: "https://docs.example.test/special",
      finalUrl: "https://docs.example.test/special",
      contentType: "text/markdown",
      method: "special-test",
      content: "Special handler content",
      fetchedAt: new Date(0).toISOString(),
      truncated: false,
      notes: ["from special handler"],
    });
    const fetch = vi.fn(async () => new Response("should not fetch", { headers: { "content-type": "text/plain" } }));
    const result = await readWeb("https://docs.example.test/special", {
      signal: new AbortController().signal,
      fetch,
    });
    expect(handleSpecialUrl).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
    expect(result.details).toMatchObject({ method: "special-test", notes: ["from special handler"] });
    expect((result.content[0] as { text: string }).text).toContain("Special handler content");
  });

  it("uses a filename extension to identify supported image payloads", async () => {
    const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: "red" } }).png().toBuffer();
    const result = await readWeb("https://docs.example.test/image.png", ports(
      new Response(png, { headers: { "content-type": "application/octet-stream" } }),
    ));
    expect(result.details).toMatchObject({ method: "image", contentType: "image/png" });
    expect(result.content.some(item => item.type === "image" && item.mimeType === "image/png")).toBe(true);
  });

  it("reports invalid image bytes instead of failing the URL read", async () => {
    const result = await readWeb("https://docs.example.test/broken.png", ports(
      new Response("not an image", { headers: { "content-type": "image/png" } }),
    ));
    expect(result.details).toMatchObject({ method: "image-invalid" });
    expect((result.content[0] as { text: string }).text).toContain("not a valid image");
  });

  it("renders a notebook with the native notebook converter", async () => {
    const notebook = JSON.stringify({
      cells: [
        { cell_type: "markdown", source: ["# Notebook title"] },
        { cell_type: "code", source: ["print('hello notebook')"], outputs: [] },
      ],
      metadata: {},
      nbformat: 4,
      nbformat_minor: 5,
    });
    const result = await readWeb("https://docs.example.test/notes.ipynb", ports(
      new Response(notebook, { headers: { "content-type": "application/x-ipynb+json" } }),
    ));
    expect(result.details).toMatchObject({ method: "notebook" });
    expect((result.content[0] as { text: string }).text).toContain("hello notebook");
  });

  it("lists root entries for ZIP and gzip-tar payloads", async () => {
    const zip = new JSZip();
    zip.file("README.md", "text");
    zip.file("nested/source.txt", "source");
    for (let index = 0; index < 505; index++) zip.file(`root-${index}.txt`, "item");
    const zipBytes = await zip.generateAsync({ type: "nodebuffer" });
    const zipResult = await readWeb("https://docs.example.test/files.zip", ports(
      new Response(zipBytes, { headers: { "content-type": "application/octet-stream" } }),
    ));
    expect(zipResult.details).toMatchObject({ method: "archive" });
    expect((zipResult.content[0] as { text: string }).text).toContain("README.md");
    const zipOutput = (zipResult.content[0] as { text: string }).text.split("---\n\n")[1] ?? "";
    expect(zipOutput).toContain("nested/");
    expect(zipOutput.split("\n")).toHaveLength(500);

    const tarHeader = Buffer.alloc(512);
    Buffer.from("root.txt").copy(tarHeader, 0);
    Buffer.from("00000000003\0").copy(tarHeader, 124);
    Buffer.from("0").copy(tarHeader, 156);
    Buffer.from("ustar\0").copy(tarHeader, 257);
    Buffer.from("00").copy(tarHeader, 263);
    setTarChecksum(tarHeader);
    const tar = Buffer.concat([tarHeader, Buffer.from("abc"), Buffer.alloc(509), Buffer.alloc(1024)]);
    const gzipResult = await readWeb("https://docs.example.test/files.tar.gz", ports(
      new Response(gzipSync(tar), { headers: { "content-type": "application/gzip" } }),
    ));
    expect(gzipResult.details).toMatchObject({ method: "archive" });
    expect((gzipResult.content[0] as { text: string }).text).toContain("root.txt");
  });

  it("returns promptly for a tar header with a negative entry size", async () => {
    const tar = Buffer.alloc(1024);
    Buffer.from("root.txt").copy(tar, 0);
    const negativeSize = (1n << 95n) - 512n;
    for (let index = 11; index >= 0; index--) {
      tar[124 + index] = Number((negativeSize >> BigInt((11 - index) * 8)) & 0xffn);
    }
    tar[124] |= 0x80;
    Buffer.from("0").copy(tar, 156);
    Buffer.from("ustar\0").copy(tar, 257);
    Buffer.from("00").copy(tar, 263);
    setTarChecksum(tar.subarray(0, 512));
    const loader = createRequire(import.meta.url).resolve("tsx");
    const readModule = new URL("./read.ts", import.meta.url).href;
    const payload = tar.toString("base64");
    const script = `
      import { readWeb } from ${JSON.stringify(readModule)};
      const payload = Buffer.from(${JSON.stringify(payload)}, "base64");
      const result = await readWeb("https://docs.example.test/malformed.tar", {
        signal: new AbortController().signal,
        fetch: async () => new Response(payload, { headers: { "content-type": "application/x-tar" } }),
      });
      if (result.details.method !== "binary") throw new Error("Expected malformed tar to use binary fallback");
      console.log("completed");
    `;
    const child = spawn(process.execPath, ["--import", loader, "--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const childOutput = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error("Malformed tar read did not finish before the child-process deadline"));
      }, 4_000);
      child.stdout.on("data", chunk => { output += chunk.toString(); });
      child.stderr.on("data", chunk => { output += chunk.toString(); });
      child.on("error", error => { clearTimeout(timer); reject(error); });
      child.on("close", code => {
        clearTimeout(timer);
        if (code === 0) resolve(output);
        else reject(new Error(`Malformed tar child exited ${code}: ${output}`));
      });
    });
    await expect(childOutput).resolves.toContain("completed");
  }, 10_000);

  it("lists SQLite tables without modifying the downloaded database", async () => {
    const require = createRequire(import.meta.url);
    const BetterSqlite = require("better-sqlite3") as new (filename: string) => {
      exec(sql: string): void;
      close(): void;
    };
    const directory = await mkdtemp(path.join(os.tmpdir(), "skoob-read-test-"));
    const filename = path.join(directory, "fixture.sqlite");
    try {
      const database = new BetterSqlite(filename);
      database.exec("CREATE TABLE chapters (id INTEGER PRIMARY KEY, title TEXT);");
      database.close();
      const bytes = await readFile(filename);
      const result = await readWeb("https://docs.example.test/book.sqlite", ports(
        new Response(bytes, { headers: { "content-type": "application/vnd.sqlite3" } }),
      ));
      expect(result.details).toMatchObject({ method: "sqlite" });
      expect((result.content[0] as { text: string }).text).toContain("chapters");
      expect(await readFile(filename)).toEqual(bytes);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("retains the original HTML if optional alternate and llms probes fail", async () => {
    const originalHtml = "<html><body><main><h1>Readable title</h1><p>Readable article body.</p></main></body></html>";
    const result = await readWeb("https://docs.example.test/article", ports(input => input.endsWith("/article")
      ? new Response(originalHtml, { headers: { "content-type": "text/html" } })
      : new Response("unavailable", { status: 404, headers: { "content-type": "text/plain" } })));
    expect(result.details).toMatchObject({ method: "native" });
    expect((result.content[0] as { text: string }).text).toContain("Readable article body.");
  });

  it("keeps the rendered low-quality HTML when linked-document and llms fallbacks fail", async () => {
    const paragraphs = Array.from({ length: 12 }, (_unused, index) => `<p>Section ${index}</p>`).join("\n");
    const html = `<html><body><main>${paragraphs}</main></body></html>`;
    const rendered = await convertHtmlToMarkdown(html);
    expect(isLowQualityOutput(rendered)).toBe(true);
    const result = await readWeb("https://docs.example.test/navigation", ports(input => input.endsWith("/navigation")
      ? new Response(html, { headers: { "content-type": "text/html" } })
      : new Response("missing", { status: 404, headers: { "content-type": "text/plain" } })));
    expect(result.details).toMatchObject({ method: "native" });
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain("Section 0");
    expect(text).not.toContain("<html>");
  });
});
