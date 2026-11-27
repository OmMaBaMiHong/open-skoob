import { createRequire } from "node:module";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { XMLParser } from "fast-xml-parser";
import JSZip from "jszip";
import mammoth from "mammoth";
import sharp from "sharp";
import { load } from "cheerio";
import { convertHtmlToMarkdown, convertNotebookToText, convertPdfToMarkdown } from "./native.js";
import { tryHtmlAlternates, tryLlmFallback, extractDocumentLinks, isLowQualityOutput } from "./read-alternates.js";
import { archiveFormatFromPath, readArchive } from "./archive/index.js";
import { handleSpecialUrl } from "./scrapers/index.js";
import { WebResearchError } from "./types.js";
import type { WebReadResult, WebResearchPorts } from "./types.js";

const MAX_READ_BYTES = 50 * 1024 * 1024;
const MAX_OUTPUT_CHARS = 500_000;
const MAX_IMAGE_SOURCE_BYTES = 20 * 1024 * 1024;
const MAX_IMAGE_OUTPUT_BYTES = 300 * 1024;
const CONVERTIBLE_EXTENSIONS = new Set([".pdf", ".docx", ".pptx", ".xlsx", ".epub"]);
const CONVERTIBLE_MIMES = new Set([
  "application/pdf", "application/x-pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/epub", "application/epub+zip", "application/x-epub+zip",
]);
const NOTEBOOK_MIMES = new Set(["application/x-ipynb+json"]);
const SQLITE_MIMES = new Set(["application/vnd.sqlite3", "application/x-sqlite3", "application/sqlite3", "application/sqlite"]);
const ARCHIVE_MIMES = new Set(["application/zip", "application/x-zip-compressed", "application/x-tar", "application/tar", "application/gzip", "application/x-gzip"]);
const IMAGE_MIME_BY_EXTENSION = new Map([[".png", "image/png"], [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"], [".gif", "image/gif"], [".webp", "image/webp"]]);
const SUPPORTED_INLINE_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): { all(): Array<Record<string, unknown>> };
  close(): void;
}

const require = createRequire(import.meta.url);
const BetterSqlite = require("better-sqlite3") as new (filename: string) => SqliteDatabase;

type XmlRecord = Record<string, any>;

function asList<T>(value: T | T[] | null | undefined): T[] {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

function textValue(value: unknown): string {
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (value && typeof value === "object" && "#text" in value) return String((value as { "#text"?: unknown })["#text"] ?? "");
  return "";
}

function parser(): XMLParser {
  return new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@_", textNodeName: "#text" });
}

function tidyMarkdown(value: string): { content: string; truncated: boolean } {
  const cleaned = value.replace(/\n{3,}/g, "\n\n").trim();
  return { content: cleaned.slice(0, MAX_OUTPUT_CHARS), truncated: cleaned.length > MAX_OUTPUT_CHARS };
}

function contentExtension(finalUrl: string, disposition: string | null): string {
  const dispositionName = /filename\*?=(?:UTF-8''|"?)([^";]+)/i.exec(disposition ?? "")?.[1];
  const candidate = dispositionName || new URL(finalUrl).pathname;
  let decoded = candidate.split(";")[0] ?? "";
  try { decoded = decodeURIComponent(decoded); } catch { /* Keep the literal filename. */ }
  const pathname = decoded.toLowerCase();
  if (pathname.endsWith(".tar.gz")) return ".tar.gz";
  return path.extname(decoded).toLowerCase();
}

async function readBodyBounded(response: Response, limit = MAX_READ_BYTES): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  const reader = response.body?.getReader();
  if (!reader) return { bytes: new Uint8Array(), truncated: false };
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      const remaining = limit - size;
      if (value.byteLength > remaining) {
        if (remaining > 0) chunks.push(value.subarray(0, remaining));
        size = limit;
        truncated = true;
        await reader.cancel();
        break;
      }
      chunks.push(value);
      size += value.byteLength;
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return { bytes, truncated };
}

function decodeText(bytes: Uint8Array, contentType: string): string {
  const charset = /charset\s*=\s*"?([^;\s"]+)/i.exec(contentType)?.[1];
  try { return new TextDecoder(charset || "utf-8").decode(bytes); }
  catch { return new TextDecoder().decode(bytes); }
}

function parseFeed(xml: string): string | undefined {
  const $ = load(xml, { xmlMode: true });
  if (!$('rss, feed').length) return undefined;
  const lines: string[] = [];
  const title = $("channel > title, feed > title").first().text().trim();
  if (title) lines.push(`# ${title}`);
  $("item, entry").each((_index, element) => {
    const item = $(element);
    const itemTitle = item.find("title").first().text().trim();
    const linkNode = item.find("link").first();
    const link = linkNode.attr("href") ?? linkNode.text().trim();
    const description = item.find("description, summary, content").first().text().replace(/\s+/g, " ").trim();
    if (itemTitle) lines.push(`\n## ${itemTitle}`);
    if (link) lines.push(link);
    if (description) lines.push(description);
  });
  return lines.length ? lines.join("\n\n") : undefined;
}

async function convertDocx(bytes: Uint8Array): Promise<{ markdown: string; title?: string }> {
  const result = await mammoth.convertToHtml({ buffer: Buffer.from(bytes) });
  const markdown = await convertHtmlToMarkdown(result.value);
  return { markdown };
}

async function convertEpub(bytes: Uint8Array): Promise<{ markdown: string; title?: string }> {
  const zip = await JSZip.loadAsync(bytes);
  const xml = parser();
  const containerXml = await zip.file("META-INF/container.xml")?.async("string");
  if (!containerXml) throw new WebResearchError("Invalid EPUB: missing container.xml");
  const container = xml.parse(containerXml) as XmlRecord;
  const rootfile = asList(container.container?.rootfiles?.rootfile)[0];
  const opfPath = rootfile?.["@_full-path"];
  if (typeof opfPath !== "string" || !opfPath) throw new WebResearchError("Invalid EPUB: missing rootfile path");
  const opfText = await zip.file(opfPath)?.async("string");
  if (!opfText) throw new WebResearchError("Invalid EPUB: missing content.opf");
  const opf = xml.parse(opfText) as XmlRecord;
  const pkg = opf.package ?? {};
  const metadata = pkg.metadata ?? {};
  const title = textValue(metadata["dc:title"]).trim() || undefined;
  const metadataLines: string[] = [];
  for (const [label, key] of [["Title", "dc:title"], ["Authors", "dc:creator"], ["Language", "dc:language"], ["Publisher", "dc:publisher"], ["Date", "dc:date"], ["Description", "dc:description"]]) {
    const value = asList(metadata[key]).map(textValue).filter(Boolean).join(", ");
    if (value) metadataLines.push(`**${label}:** ${value}`);
  }
  const manifest = new Map<string, string>();
  for (const item of asList(pkg.manifest?.item)) {
    if (typeof item?.["@_id"] === "string" && typeof item?.["@_href"] === "string") manifest.set(item["@_id"], item["@_href"]);
  }
  const opfDirectory = path.posix.dirname(opfPath);
  const sections = metadataLines.length ? [metadataLines.join("\n")] : [];
  for (const spineItem of asList(pkg.spine?.itemref)) {
    const href = manifest.get(spineItem?.["@_idref"]);
    if (!href) continue;
    const chapterPath = path.posix.normalize(path.posix.join(opfDirectory === "." ? "" : opfDirectory, href));
    const html = await zip.file(chapterPath)?.async("string");
    if (!html) continue;
    const markdown = await convertHtmlToMarkdown(html);
    if (markdown.trim()) sections.push(markdown.trim());
  }
  if (!sections.length) throw new WebResearchError("EPUB contains no readable spine chapters");
  return { markdown: sections.join("\n\n"), ...(title ? { title } : {}) };
}

async function convertXlsx(bytes: Uint8Array): Promise<{ markdown: string }> {
  const zip = await JSZip.loadAsync(bytes);
  const xml = parser();
  const sharedXml = await zip.file("xl/sharedStrings.xml")?.async("string");
  const sharedDoc = sharedXml ? xml.parse(sharedXml) as XmlRecord : {};
  const shared = asList(sharedDoc.sst?.si).map(item => item?.t != null ? textValue(item.t) : asList(item?.r).map(run => textValue(run?.t)).join(""));
  const workbookXml = await zip.file("xl/workbook.xml")?.async("string");
  if (!workbookXml) throw new WebResearchError("Invalid XLSX: missing workbook.xml");
  const workbook = xml.parse(workbookXml) as XmlRecord;
  const relationsXml = await zip.file("xl/_rels/workbook.xml.rels")?.async("string");
  const relations = relationsXml ? xml.parse(relationsXml) as XmlRecord : {};
  const relMap = new Map<string, string>();
  for (const relation of asList(relations.Relationships?.Relationship)) relMap.set(relation["@_Id"], relation["@_Target"]);
  const sections: string[] = [];
  for (const sheet of asList(workbook.workbook?.sheets?.sheet)) {
    const target = relMap.get(sheet?.["@_r:id"]);
    if (!target) continue;
    const sheetPath = path.posix.normalize(target.startsWith("/") ? target.slice(1) : path.posix.join("xl", target));
    const sheetXml = await zip.file(sheetPath)?.async("string");
    if (!sheetXml) continue;
    const document = xml.parse(sheetXml) as XmlRecord;
    const rows = asList(document.worksheet?.sheetData?.row);
    const tableRows = rows.map(row => asList(row?.c).map(cell => {
      const value = cell?.v;
      if (cell?.["@_t"] === "s") return shared[Number(value)] ?? "";
      if (cell?.["@_t"] === "inlineStr") {
        const inline = cell.is;
        return inline?.t != null ? textValue(inline.t) : asList(inline?.r).map(run => textValue(run?.t)).join("");
      }
      if (cell?.["@_t"] === "b") return value === 1 || value === "1" ? "TRUE" : "FALSE";
      return value == null ? "" : String(value);
    }));
    if (!tableRows.length) continue;
    const width = Math.max(...tableRows.map(row => row.length));
    for (const row of tableRows) while (row.length < width) row.push("");
    const [header, ...body] = tableRows;
    sections.push(`## ${sheet?.["@_name"] ?? "Sheet"}`);
    sections.push([`| ${header.join(" | ")} |`, `| ${header.map(() => "---").join(" | ")} |`, ...body.map(row => `| ${row.join(" | ")} |`)].join("\n"));
  }
  return { markdown: sections.join("\n\n") };
}

function paragraphText(paragraph: XmlRecord): string {
  return asList(paragraph?.["a:r"]).map(run => textValue(run?.["a:t"])).join("").trim();
}

function shapeText(shape: XmlRecord): string {
  return asList(shape?.["p:txBody"]?.["a:p"]).map(paragraphText).filter(Boolean).join("\n").trim();
}

function slideTable(frame: XmlRecord): string | undefined {
  const table = frame?.["a:graphic"]?.["a:graphicData"]?.["a:tbl"];
  const rows = asList(table?.["a:tr"]).map(row => asList(row?.["a:tc"]).map(cell => {
    const body = cell?.["a:txBody"];
    return asList(body?.["a:p"]).map(paragraphText).filter(Boolean).join(" ");
  }));
  if (!rows.length) return undefined;
  const [header, ...body] = rows;
  for (const row of body) while (row.length < header.length) row.push("");
  return [`| ${header.join(" | ")} |`, `| ${header.map(() => "---").join(" | ")} |`, ...body.map(row => `| ${row.join(" | ")} |`)].join("\n");
}

async function convertPptx(bytes: Uint8Array): Promise<{ markdown: string }> {
  const zip = await JSZip.loadAsync(bytes);
  const xml = parser();
  const presentationXml = await zip.file("ppt/presentation.xml")?.async("string");
  if (!presentationXml) throw new WebResearchError("Invalid PPTX: missing presentation.xml");
  const presentation = xml.parse(presentationXml) as XmlRecord;
  const relationXml = await zip.file("ppt/_rels/presentation.xml.rels")?.async("string");
  const relations = relationXml ? xml.parse(relationXml) as XmlRecord : {};
  const relMap = new Map<string, string>();
  for (const relation of asList(relations.Relationships?.Relationship)) relMap.set(relation["@_Id"], relation["@_Target"]);
  let slidePaths = asList(presentation["p:presentation"]?.["p:sldIdLst"]?.["p:sldId"])
    .map(item => relMap.get(item?.["@_r:id"])).filter((item): item is string => Boolean(item))
    .map(target => path.posix.normalize(target.startsWith("/") ? target.slice(1) : path.posix.join("ppt", target)));
  if (!slidePaths.length) {
    slidePaths = Object.keys(zip.files).filter(name => /^ppt\/slides\/slide\d+\.xml$/.test(name))
      .sort((left, right) => Number(/slide(\d+)/.exec(left)?.[1]) - Number(/slide(\d+)/.exec(right)?.[1]));
  }
  const sections: string[] = [];
  for (let index = 0; index < slidePaths.length; index++) {
    const slideXml = await zip.file(slidePaths[index]!)?.async("string");
    if (!slideXml) continue;
    const slide = xml.parse(slideXml) as XmlRecord;
    const tree = slide["p:sld"]?.["p:cSld"]?.["p:spTree"];
    if (!tree) continue;
    const lines = [`<!-- Slide ${index + 1} -->`];
    let title = true;
    for (const shape of asList(tree["p:sp"])) {
      const text = shapeText(shape);
      if (!text) continue;
      lines.push(title ? `# ${text}` : text);
      title = false;
    }
    for (const frame of asList(tree["p:graphicFrame"])) {
      const table = slideTable(frame);
      if (table) lines.push(table);
    }
    const notePath = slidePaths[index]!.replace(/slides\/slide(\d+).xml$/, "notesSlides/notesSlide$1.xml");
    const notesXml = await zip.file(notePath)?.async("string");
    if (notesXml) {
      const note = xml.parse(notesXml) as XmlRecord;
      const noteTree = note["p:notes"]?.["p:cSld"]?.["p:spTree"];
      const noteText = asList(noteTree?.["p:sp"]).filter(shape => shape?.["p:nvSpPr"]?.["p:nvPr"]?.["p:ph"]?.["@_type"] !== "sldImg").map(shapeText).filter(Boolean);
      if (noteText.length) lines.push("\n### Notes:", ...noteText);
    }
    sections.push(lines.join("\n"));
  }
  return { markdown: sections.join("\n\n").trim() };
}

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  const units = ["KB", "MB", "GB"];
  let value = size / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}

function looksLikeSqlite(bytes: Uint8Array): boolean {
  return bytes.length >= 16 && Buffer.from(bytes.subarray(0, 16)).toString("binary") === "SQLite format 3\0";
}

async function listSqliteTables(bytes: Uint8Array): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "skoob-web-research-sqlite-"));
  const filename = path.join(directory, "payload.sqlite");
  let database: SqliteDatabase | undefined;
  try {
    await writeFile(filename, bytes);
    database = new BetterSqlite(filename);
    database.exec("PRAGMA query_only = ON; PRAGMA busy_timeout = 3000;");
    const tables = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name LIMIT 500").all();
    return tables.map(table => String(table.name ?? "")).filter(Boolean).join("\n") || "(no tables)";
  } finally {
    database?.close();
    await rm(directory, { recursive: true, force: true });
  }
}

function sampleLooksBinary(text: string): boolean {
  const limit = Math.min(text.length, 4096);
  let replacementCount = 0;
  for (let index = 0; index < limit; index++) {
    const code = text.charCodeAt(index);
    if (code === 0) return true;
    if (code === 0xfffd) replacementCount++;
  }
  return limit > 0 && replacementCount >= 3 && replacementCount / limit > 0.01;
}

async function convertDocument(bytes: Uint8Array, extension: string, signal?: AbortSignal): Promise<{ content: string; ok: boolean; error?: string }> {
  signal?.throwIfAborted();
  const ext = extension.toLowerCase();
  try {
    let content: string;
    if (ext === ".pdf") {
      const pdf = await convertPdfToMarkdown(bytes);
      const ocrNote = pdf.pagesNeedingOcr.length
        ? `\n\nText extraction is incomplete for PDF pages ${pdf.pagesNeedingOcr.join(", ")}. Use the browser prelude to render those pages or OCR them.`
        : "";
      content = `${pdf.markdown}${ocrNote}`;
    } else if (ext === ".docx") content = (await convertDocx(bytes)).markdown;
    else if (ext === ".epub") content = (await convertEpub(bytes)).markdown;
    else if (ext === ".pptx") content = (await convertPptx(bytes)).markdown;
    else if (ext === ".xlsx") content = (await convertXlsx(bytes)).markdown;
    else return { content: "", ok: false, error: `No in-process converter for ${ext || "this file type"}` };
    signal?.throwIfAborted();
    return content.trim() ? { content, ok: true } : { content: "", ok: false, error: "Document conversion produced no readable content" };
  } catch (error) {
    signal?.throwIfAborted();
    return { content: "", ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function resizeInlineImage(bytes: Uint8Array, mimeType: string): Promise<{ bytes: Uint8Array; mimeType: string; note?: string } | undefined> {
  if (bytes.byteLength > MAX_IMAGE_SOURCE_BYTES) return undefined;
  const image = sharp(bytes, { animated: false, failOn: "none" });
  const metadata = await image.metadata();
  if (!metadata.width || !metadata.height) return undefined;
  const width = Math.min(1568, metadata.width);
  const height = Math.min(1568, metadata.height);
  const scaledWidth = Math.round(metadata.width * Math.min(1, width / metadata.width, height / metadata.height));
  const scaledHeight = Math.round(metadata.height * Math.min(1, width / metadata.width, height / metadata.height));
  let variants: Array<{ bytes: Uint8Array; mimeType: string }>;
  if (metadata.width === scaledWidth && metadata.height === scaledHeight && bytes.byteLength <= MAX_IMAGE_OUTPUT_BYTES / 4) {
    return { bytes, mimeType };
  }
  const makeVariants = async (targetWidth: number, targetHeight: number, quality: number) => {
    const base = sharp(bytes, { animated: false, failOn: "none" }).resize(targetWidth, targetHeight, { fit: "inside", withoutEnlargement: true });
    const outputs = await Promise.all([
      base.clone().png().toBuffer().then(value => ({ bytes: value, mimeType: "image/png" })),
      base.clone().jpeg({ quality }).toBuffer().then(value => ({ bytes: value, mimeType: "image/jpeg" })),
      ...(["1", "true"].includes(process.env.OMP_NO_WEBP?.toLowerCase() ?? "") ? [] : [
        base.clone().webp({ quality }).toBuffer().then(value => ({ bytes: value, mimeType: "image/webp" })),
      ]),
    ]);
    return outputs.sort((a, b) => a.bytes.byteLength - b.bytes.byteLength);
  };
  variants = await makeVariants(scaledWidth, scaledHeight, 80);
  let best = variants[0]!;
  if (best.bytes.byteLength > MAX_IMAGE_OUTPUT_BYTES) {
    for (const quality of [70, 60, 50, 40]) {
      variants = await makeVariants(scaledWidth, scaledHeight, quality);
      best = variants[0]!;
      if (best.bytes.byteLength <= MAX_IMAGE_OUTPUT_BYTES) break;
    }
  }
  if (best.bytes.byteLength > MAX_IMAGE_OUTPUT_BYTES) {
    for (const scale of [0.75, 0.5, 0.35, 0.25]) {
      const targetWidth = Math.round(scaledWidth * scale);
      const targetHeight = Math.round(scaledHeight * scale);
      if (targetWidth < 100 || targetHeight < 100) break;
      for (const quality of [70, 60, 50, 40]) {
        variants = await makeVariants(targetWidth, targetHeight, quality);
        best = variants[0]!;
        if (best.bytes.byteLength <= MAX_IMAGE_OUTPUT_BYTES) break;
      }
      if (best.bytes.byteLength <= MAX_IMAGE_OUTPUT_BYTES) break;
    }
  }
  const note = scaledWidth !== metadata.width || scaledHeight !== metadata.height
    ? `[Image: original ${metadata.width}x${metadata.height}, displayed at ${scaledWidth}x${scaledHeight}. Multiply coordinates by ${(metadata.width / scaledWidth).toFixed(2)} to map to original image.]`
    : undefined;
  return { bytes: best.bytes, mimeType: best.mimeType, ...(note ? { note } : {}) };
}

function formatReadText(finalUrl: string, contentType: string, method: string, notes: string[], content: string): string {
  const lines = [`URL: ${finalUrl}`, `Content-Type: ${contentType}`, `Method: ${method}`];
  if (notes.length) lines.push(`Notes: ${notes.join("; ")}`);
  return `${lines.join("\n")}\n\n---\n\n${content}`;
}

interface FetchedResource {
  response: Response;
  bytes: Uint8Array;
  truncated: boolean;
  finalUrl: string;
  contentType: string;
  rawContentType: string;
}

async function fetchResource(
  ports: WebResearchPorts,
  url: string,
  options: { headers?: Record<string, string>; timeoutMs?: number } = {},
): Promise<FetchedResource> {
  ports.signal.throwIfAborted();
  const requestSignal = AbortSignal.any([ports.signal, AbortSignal.timeout(options.timeoutMs ?? 60_000)]);
  const init: RequestInit = { signal: requestSignal };
  if (options.headers) init.headers = options.headers;
  const response = await ports.fetch(url, init);
  ports.signal.throwIfAborted();
  const body = await readBodyBounded(response);
  const rawContentType = response.headers.get("content-type") ?? "application/octet-stream";
  return {
    response,
    bytes: body.bytes,
    truncated: body.truncated,
    finalUrl: response.url || url,
    contentType: rawContentType.split(";")[0]!.trim().toLowerCase(),
    rawContentType,
  };
}

async function loadTextPage(
  ports: WebResearchPorts,
  url: string,
  options?: { headers?: Record<string, string>; timeoutMs?: number },
): Promise<{ ok: boolean; content: string; contentType: string }> {
  try {
    const resource = await fetchResource(ports, url, options);
    return {
      ok: resource.response.ok,
      content: decodeText(resource.bytes, resource.rawContentType),
      contentType: resource.contentType,
    };
  } catch {
    ports.signal.throwIfAborted();
    return { ok: false, content: "", contentType: "" };
  }
}

function documentExtension(contentType: string, extension: string): string {
  if (CONVERTIBLE_EXTENSIONS.has(extension)) return extension;
  const byMime = new Map([
    ["application/pdf", ".pdf"], ["application/x-pdf", ".pdf"],
    ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", ".docx"],
    ["application/vnd.openxmlformats-officedocument.presentationml.presentation", ".pptx"],
    ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ".xlsx"],
    ["application/epub", ".epub"], ["application/epub+zip", ".epub"], ["application/x-epub+zip", ".epub"],
  ]);
  return byMime.get(contentType) ?? "";
}

function formatSpecialResult(result: Awaited<ReturnType<typeof handleSpecialUrl>>, requestedUrl: string): WebReadResult | undefined {
  if (!result) return undefined;
  const output = tidyMarkdown(result.content);
  const notes = [...result.notes];
  if (output.truncated && !notes.some(note => note.includes(`${MAX_OUTPUT_CHARS} characters`))) {
    notes.push(`Rendered output exceeded ${MAX_OUTPUT_CHARS} characters and was truncated`);
  }
  return {
    content: [{ type: "text", text: formatReadText(result.finalUrl, result.contentType, result.method, notes, output.content) }],
    details: {
      kind: "url", url: requestedUrl, finalUrl: result.finalUrl, contentType: result.contentType,
      method: result.method, truncated: result.truncated || output.truncated, notes,
      fetchedAt: result.fetchedAt,
    },
  };
}

function binaryNotice(contentType: string, bytes: number, finalUrl: string): string {
  return `[Binary content: ${contentType || "application/octet-stream"}, ${formatBytes(bytes)}] ${finalUrl}`;
}

export async function readWeb(url: string, ports: WebResearchPorts): Promise<WebReadResult> {
  ports.signal.throwIfAborted();
  let requested: URL;
  try { requested = new URL(url); }
  catch { throw new WebResearchError("Only public HTTP(S) URL reads are supported"); }
  if (requested.protocol !== "http:" && requested.protocol !== "https:") throw new WebResearchError("Only public HTTP(S) URL reads are supported");

  try {
    const special = await handleSpecialUrl(requested.href, {
      fetch: ports.fetch,
      signal: ports.signal,
      convertDocument,
    });
    const result = formatSpecialResult(special, requested.href);
    if (result) return result;
  } catch {
    ports.signal.throwIfAborted();
    // A site-specific parser is optional; a parser/API failure falls through to the ordinary URL reader.
  }

  const resource = await fetchResource(ports, requested.href);
  const { response, bytes, finalUrl, rawContentType } = resource;
  if (!response.ok) throw new WebResearchError(`Web page returned HTTP ${response.status}`, undefined, response.status);
  const extension = contentExtension(finalUrl, response.headers.get("content-disposition"));
  let contentType = resource.contentType;
  if (IMAGE_MIME_BY_EXTENSION.has(extension)
      && (!contentType || contentType === "application/octet-stream" || contentType === "application/binary"
        || contentType === "application/x-download")) {
    contentType = IMAGE_MIME_BY_EXTENSION.get(extension)!;
  }
  const notes: string[] = [];
  if (resource.truncated) notes.push("Response body exceeded 50 MiB and was cut mid-stream; content is incomplete");
  let method = "native";
  let markdown = "";
  let imageContent: WebReadResult["content"][number] | undefined;

  if (NOTEBOOK_MIMES.has(contentType) || extension === ".ipynb") {
    method = "notebook";
    try {
      markdown = convertNotebookToText(decodeText(bytes, rawContentType), finalUrl);
    } catch (error) {
      notes.push(`Notebook conversion failed: ${error instanceof Error ? error.message : String(error)}`);
      markdown = binaryNotice(contentType, bytes.byteLength, finalUrl);
      method = "binary";
    }
  } else if (SQLITE_MIMES.has(contentType) || [".sqlite", ".sqlite3", ".db", ".db3"].includes(extension) || looksLikeSqlite(bytes)) {
    method = "sqlite";
    try {
      markdown = await listSqliteTables(bytes);
    } catch (error) {
      notes.push(`SQLite table listing failed: ${error instanceof Error ? error.message : String(error)}`);
      markdown = binaryNotice(contentType, bytes.byteLength, finalUrl);
      method = "binary";
    }
  } else if (contentType.startsWith("image/")) {
    if (!SUPPORTED_INLINE_IMAGE_MIMES.has(contentType)) {
      method = "image-unsupported";
      notes.push(`Image MIME type ${contentType} is unsupported for inline model serialization`);
      markdown = `Fetched image content (${contentType}), but only PNG, JPEG, GIF, and WebP can be rendered inline.`;
    } else {
      let resized: Awaited<ReturnType<typeof resizeInlineImage>>;
      try { resized = await resizeInlineImage(bytes, contentType); }
      catch {
        ports.signal.throwIfAborted();
        resized = undefined;
      }
      if (!resized) {
        method = bytes.byteLength > MAX_IMAGE_SOURCE_BYTES ? "image-too-large" : "image-invalid";
        markdown = bytes.byteLength > MAX_IMAGE_SOURCE_BYTES
          ? `Fetched image content (${contentType}), but it is too large to inline render.`
          : `Fetched payload was labeled ${contentType}, but bytes were not a valid image.`;
      } else {
        method = "image";
        const summary = [`Fetched image content (${resized.mimeType}).`, resized.note].filter(Boolean).join("\n");
        markdown = summary;
        imageContent = { type: "image", data: Buffer.from(resized.bytes).toString("base64"), mimeType: resized.mimeType };
      }
    }
  } else if (CONVERTIBLE_MIMES.has(contentType) || CONVERTIBLE_EXTENSIONS.has(extension)) {
    method = "markit";
    const ext = documentExtension(contentType, extension);
    const converted = await convertDocument(bytes, ext, ports.signal);
    if (converted.ok) markdown = converted.content;
    else {
      method = "binary";
      notes.push(converted.error ?? "Document conversion failed");
      markdown = binaryNotice(contentType, bytes.byteLength, finalUrl);
    }
  } else {
    const rawText = decodeText(bytes, rawContentType);
    const archiveHint = archiveFormatFromPath(extension) ?? archiveFormatFromPath(finalUrl);
    const rawLooksBinary = sampleLooksBinary(rawText);
    if (archiveHint || ARCHIVE_MIMES.has(contentType) || rawLooksBinary) {
      try {
        const archive = await readArchive(bytes, archiveHint);
        if (archive) {
          method = "archive";
          markdown = archive.content;
        } else if (rawLooksBinary) {
          method = "binary";
          markdown = binaryNotice(contentType, bytes.byteLength, finalUrl);
        }
      } catch (error) {
        method = "binary";
        notes.push(`Archive rendering failed: ${error instanceof Error ? error.message : String(error)}`);
        markdown = binaryNotice(contentType, bytes.byteLength, finalUrl);
      }
    }
    if (!markdown && (/application\/(?:json|[^;]+\+json)/i.test(contentType) || contentType === "text/json")) {
      try { markdown = JSON.stringify(JSON.parse(rawText) as unknown, null, 2); }
      catch { markdown = rawText; }
      method = "json";
    } else if (!markdown && /application\/(?:rss\+xml|atom\+xml)|application\/xml|text\/xml/i.test(contentType)) {
      const feed = parseFeed(rawText);
      markdown = feed ?? rawText;
      method = feed ? "feed" : "native";
    } else if (!markdown && (/text\/html|application\/xhtml\+xml/i.test(contentType) || /^\s*<!doctype html|^\s*<html\b/i.test(rawText))) {
      const alternative = await tryHtmlAlternates(rawText, finalUrl, {
        signal: ports.signal,
        originalUrl: requested.href,
        loadPage: (target, options) => loadTextPage(ports, target, options),
        parseFeed,
      });
      if (alternative) {
        markdown = alternative.content;
        contentType = alternative.contentType || contentType;
        method = alternative.method;
        notes.push(alternative.note);
      } else {
        let converted = "";
        let conversionFailed = false;
        try { converted = await convertHtmlToMarkdown(rawText); }
        catch (error) {
          conversionFailed = true;
          notes.push(`HTML conversion failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        const lowQuality = conversionFailed || !converted.trim() || isLowQualityOutput(converted);
        if (!lowQuality) {
          markdown = converted;
          method = "native";
        } else if (!conversionFailed && converted.trim()) {
          const documentUrl = extractDocumentLinks(rawText, finalUrl)[0];
          if (documentUrl) {
            try {
              const linked = await fetchResource(ports, documentUrl, { timeoutMs: 20_000 });
              if (linked.response.ok) {
                const linkedType = linked.contentType;
                const linkedExtension = contentExtension(linked.finalUrl, linked.response.headers.get("content-disposition"));
                const ext = documentExtension(linkedType, linkedExtension);
                if (ext) {
                  const document = await convertDocument(linked.bytes, ext, ports.signal);
                  if (document.ok && document.content.trim().length > converted.trim().length) {
                    markdown = document.content;
                    method = "extracted-document";
                    contentType = "application/document";
                    notes.push(`Extracted and converted document: ${documentUrl}`);
                  } else if (!document.ok && document.error) {
                    notes.push(`markit conversion failed: ${document.error}`);
                  }
                }
              }
            } catch (error) {
              ports.signal.throwIfAborted();
              notes.push(`Binary fetch failed: ${error instanceof Error ? error.message : String(error)}`);
            }
          }
          if (!markdown) {
            const llm = await tryLlmFallback(finalUrl, {
              signal: ports.signal,
              loadPage: (target, options) => loadTextPage(ports, target, options),
            });
            if (llm) {
              markdown = llm.content;
              contentType = llm.contentType;
              method = llm.method;
              notes.push(llm.note);
            } else {
              markdown = converted;
              method = "native";
              notes.push("Page appears to require JavaScript or is mostly navigation");
            }
          }
        } else {
          const llm = await tryLlmFallback(finalUrl, {
            signal: ports.signal,
            loadPage: (target, options) => loadTextPage(ports, target, options),
          });
          if (llm) {
            markdown = llm.content;
            contentType = llm.contentType;
            method = llm.method;
            notes.push(llm.note);
          } else {
            markdown = rawText;
            method = conversionFailed ? "raw-html" : "native";
          }
        }
      }
    } else if (!markdown && (/^text\//i.test(contentType) || /markdown/i.test(contentType))) {
      markdown = rawText;
      method = "native";
    } else if (!markdown) {
      if (rawLooksBinary) {
        method = "binary";
        markdown = binaryNotice(contentType, bytes.byteLength, finalUrl);
      } else {
        markdown = rawText;
        method = "native";
      }
    }
  }

  if (!markdown.trim() && !imageContent) throw new WebResearchError("Web page did not contain readable content");
  const output = tidyMarkdown(markdown);
  if (output.truncated) notes.push(`Rendered output exceeded ${MAX_OUTPUT_CHARS} characters and was truncated`);
  const content: WebReadResult["content"] = [{ type: "text", text: formatReadText(finalUrl, contentType, method, notes, output.content) }];
  if (imageContent) content.push(imageContent);
  return {
    content,
    details: {
      kind: "url", url: requested.href, finalUrl, contentType, method,
      truncated: resource.truncated || output.truncated, notes, status: response.status,
    },
  };
}
