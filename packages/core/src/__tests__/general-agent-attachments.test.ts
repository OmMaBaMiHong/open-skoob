import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import JSZip from "jszip";
import { afterAll, beforeAll, expect, it } from "vitest";
import { GeneralAttachmentService } from "../agent/general/attachments.js";
import { parseDocument } from "../agent/general/document-parser.js";
import { GeneralAgentStore } from "../db/general-agent-store.js";
import { GENERAL_ATTACHMENT_MAX_BYTES } from "../agent/general/contracts.js";

// Original fixture: each chapter has a fact absent from the others; emoji exercises code-point offsets.
const NOVEL = "第一章 雨桥\n沈星🌙把青铜钥匙交给卖伞人，暗号是雨桥七响。\n第二章 盐塔\n卖伞人住在盐塔第十三层，窗边养着一只蓝鹊。\n第三章 归舟\n沈星没有打开铁箱，她把钥匙藏入红色船灯。\n";
let pool: Pool;
let service: GeneralAttachmentService;
let store: GeneralAgentStore;
let root: string;
beforeAll(async () => {
  const url = new URL(process.env.SKOOB_DATABASE_URL!);
  if (!url.searchParams.get("options")?.includes("search_path=")) throw new Error("Real isolated test schema is required");
  pool = new Pool({ connectionString: url.toString() });
  root = await mkdtemp(join(tmpdir(), "skoob-general-attachments-"));
  service = new GeneralAttachmentService(pool, root);
  store = new GeneralAgentStore(pool);
});
afterAll(async () => { await pool?.end(); if (root) await rm(root, { recursive: true, force: true }); });
async function session() {
  const owner = randomUUID();
  return { owner, sessionId: (await store.createSession(owner, randomUUID())).sessionId };
}
async function* stream(bytes: Uint8Array) {
  yield bytes.subarray(0, Math.floor(bytes.length / 2));
  yield bytes.subarray(Math.floor(bytes.length / 2));
}
async function upload(owner: string, sessionId: string, filename = "原创小说.txt", bytes = Buffer.from(NOVEL)) {
  return service.upload(owner, sessionId, { clientUploadId: randomUUID(), filename, stream: stream(bytes) });
}
function pdf(pages: string[]): Buffer {
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", `<< /Type /Pages /Kids [${pages.map((_, i) => `${4 + i * 2} 0 R`).join(" ")}] /Count ${pages.length} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
  for (const [i, text] of pages.entries()) {
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`);
    const content = text ? `BT /F1 12 Tf 20 200 Td (${text}) Tj ET` : "";
    objects.push(`<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`);
  }
  let body = "%PDF-1.4\n";
  const offsets = [0];
  for (const [i, object] of objects.entries()) { offsets.push(Buffer.byteLength(body)); body += `${i + 1} 0 obj\n${object}\nendobj\n`; }
  const xref = Buffer.byteLength(body);
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.slice(1).map(at => `${String(at).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body);
}

it("decodes UTF-8, BOM-marked UTF-16 and GBK legacy bytes; asks only for undecodable garbage", async () => {
  const utf8 = await parseDocument({ filename: "a.txt", bytes: Buffer.from(NOVEL) });
  const utf16 = await parseDocument({ filename: "a.txt", bytes: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(NOVEL, "utf16le")]) });
  expect(utf8.text).toBe(NOVEL);
  expect(utf16.text).toBe(NOVEL);
  // GBK 存量 txt（如「中文」的 0xd6 0xd0 0xce 0xc4）现在自动探测直接解出，
  // 不再抛 ENCODING_UNCERTAIN 让用户走显式指定的重试死胡同。
  const chinese = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]);
  const auto = await parseDocument({ filename: "a.txt", bytes: chinese });
  expect(auto.text).toBe("中文");
  expect(auto.encoding).toBe("gb18030");
  expect((await parseDocument({ filename: "a.txt", bytes: chinese, encoding: "gb18030" })).text).toBe("中文");
  // 严格 UTF-8 与严格 GB18030 都过不了的字节，才真的需要用户介入。
  await expect(parseDocument({ filename: "a.txt", bytes: Buffer.from([0xff]) })).rejects.toMatchObject({ code: "ENCODING_UNCERTAIN" });
});

it("preserves PDF page citations and identifies pages that require OCR", async () => {
  const document = await parseDocument({ filename: "novel.pdf", bytes: pdf(["The code is RAIN-SEVEN", "", "The key is in the RED LAMP"]) });
  expect(document.ocrPages).toEqual([2]);
  expect(document.segments.filter(s => s.page === 3).map(s => Array.from(document.text).slice(s.start, s.end).join(""))).toEqual([expect.stringContaining("RED LAMP")]);
});

it("extracts actual DOCX raw text without converting untrusted text into HTML", async () => {
  const zip = new JSZip();
  zip.file("[Content_Types].xml", '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  zip.file("word/document.xml", '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>第一章 雨桥</w:t></w:r></w:p><w:p><w:r><w:t>秘密在红色船灯 &lt;script&gt;alert(1)&lt;/script&gt;</w:t></w:r></w:p></w:body></w:document>');
  const result = await parseDocument({ filename: "novel.docx", bytes: await zip.generateAsync({ type: "nodebuffer" }) });
  expect(result.text).toContain("秘密在红色船灯 <script>alert(1)</script>");
  expect(result.kind).toBe("text");
});

it("detects image bytes, rejects empty, corrupt and unsupported inputs, and bounds upload streams", async () => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZbJkAAAAASUVORK5CYII=", "base64");
  expect((await parseDocument({ filename: "misnamed.txt", bytes: png })).mimeType).toBe("image/png");
  await expect(parseDocument({ filename: "empty.txt", bytes: Buffer.alloc(0) })).rejects.toMatchObject({ code: "EMPTY_FILE" });
  await expect(parseDocument({ filename: "bad.pdf", bytes: Buffer.from("%PDF-broken") })).rejects.toMatchObject({ code: "PARSE_FAILED" });
  await expect(parseDocument({ filename: "bad.exe", bytes: Buffer.from("binary") })).rejects.toMatchObject({ code: "UNSUPPORTED_TYPE" });
  const { owner, sessionId } = await session();
  async function* oversize() { const chunk = Buffer.alloc(1024 * 1024); for (let i = 0; i <= GENERAL_ATTACHMENT_MAX_BYTES / chunk.length; i++) yield chunk; }
  await expect(service.upload(owner, sessionId, { clientUploadId: randomUUID(), filename: "huge.txt", stream: oversize() })).rejects.toMatchObject({ code: "RESOURCE_LIMIT" });
  expect(await service.list(owner, sessionId)).toHaveLength(0);
});

it("keeps same-name novels separate, survives a new service instance and enforces owner plus session", async () => {
  const { owner, sessionId } = await session();
  const a = await upload(owner, sessionId);
  const b = await upload(owner, sessionId, "原创小说.txt", Buffer.from("第一章 别的书\n唯一事实是银色风铃。"));
  expect(a.status).toBe("stored");
  expect(a.id).not.toBe(b.id);
  await service.parse(owner, sessionId, a.id, 1);
  await service.parse(owner, sessionId, b.id, 1);
  const recreated = new GeneralAttachmentService(pool, root);
  expect((await recreated.search(owner, sessionId, { attachmentId: a.id, revision: 1, query: "红色船灯" })).matches).toHaveLength(1);
  expect((await recreated.search(owner, sessionId, { attachmentId: b.id, revision: 1, query: "红色船灯" })).matches).toHaveLength(0);
  await expect(recreated.original("stranger", sessionId, a.id, 1)).rejects.toMatchObject({ code: "NOT_FOUND" });
  const other = (await store.createSession(owner, randomUUID())).sessionId;
  await expect(recreated.read(owner, other, { attachmentId: a.id, revision: 1 })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(recreated.read(owner, sessionId, { attachmentId: a.id, revision: 2 })).rejects.toMatchObject({ code: "NOT_FOUND" });
});

it("returns every code point exactly once across pages, including emoji and chapter-specific reads", async () => {
  const { owner, sessionId } = await session();
  const a = await upload(owner, sessionId);
  await service.parse(owner, sessionId, a.id, 1);
  let cursor = 0;
  let resultText = "";
  do {
    const result = await service.read(owner, sessionId, { attachmentId: a.id, revision: 1, cursor, maxChars: 19 });
    for (const span of result.citations) expect(result.text).toContain(Array.from(NOVEL).slice(span.start, span.end).join(""));
    resultText += result.text;
    if (result.nextCursor === null) break;
    expect(result.nextCursor).toBeGreaterThan(cursor);
    cursor = result.nextCursor;
  } while (cursor < 1000);
  expect(resultText).toBe(NOVEL);
  const chapter = await service.read(owner, sessionId, { attachmentId: a.id, revision: 1, chapterId: "chapter-2" });
  expect(chapter.text).toContain("盐塔第十三层");
  expect(chapter.text).not.toContain("红色船灯");
  const found = await service.search(owner, sessionId, { attachmentId: a.id, revision: 1, query: "蓝鹊" });
  for (const match of found.matches) expect(Array.from(NOVEL).slice(match.span.start, match.span.end).join("")).toBe(match.text);
  expect((await service.outline(owner, sessionId, a.id, 1)).sections).toHaveLength(3);
});

it("reuses concurrent uploads and accepts replacement files without changing existing references", async () => {
  const { owner, sessionId } = await session();
  const clientUploadId = randomUUID();
  const results = await Promise.all(Array.from({ length: 5 }, () => service.upload(owner, sessionId, { clientUploadId, filename: "a.txt", stream: stream(Buffer.from(NOVEL)) })));
  expect(new Set(results.map(r => r.id)).size).toBe(1);
  const replacement = await service.upload(owner, sessionId, { clientUploadId, filename: "a.txt", stream: stream(Buffer.from("changed")) });
  const retried = await service.upload(owner, sessionId, { clientUploadId, filename: "a.txt", stream: stream(Buffer.from("changed")) });
  expect(replacement.id).not.toBe(results[0]!.id);
  expect(retried.id).toBe(replacement.id);
  expect((await service.original(owner, sessionId, results[0]!.id, 1)).bytes.toString()).toBe(NOVEL);
  expect((await service.original(owner, sessionId, replacement.id, 1)).bytes.toString()).toBe("changed");
  expect(await service.list(owner, sessionId)).toHaveLength(2);
});

it("keeps a failed parse recoverable and releases the original waiting message after encoding is supplied", async () => {
  const { owner, sessionId } = await session();
  // 无 BOM 的 UTF-16LE「text」：默认探测按 UTF-8 解出 NUL 控制字节被拒
  // （这也是它无法被自动认出的原因——字节本身有歧义），显式指定后可恢复。
  const a = await upload(owner, sessionId, "u16.txt", Buffer.from([0x74, 0x00, 0x65, 0x00, 0x78, 0x00, 0x74, 0x00]));
  const receipt = await store.submitMessage(owner, { messageId: randomUUID(), sessionId,
    parts: [{ type: "text", text: "拆书" }, { type: "resource", ref: { kind: "attachment", id: a.id, revision: 1 } }],
    model: { service: "fixture", model: "fixture" }, selectedSkillAssetIds: [], selectedAgentAssetIds: [], capabilityRefs: [], creationStrategy: "fast" });
  expect(receipt.status).toBe("waiting_resources");
  const failed = await service.parse(owner, sessionId, a.id, 1);
  expect(failed.error?.code).toBe("ENCODING_UNCERTAIN");
  expect(failed.status).toBe("failed");
  expect(await store.claimRun(receipt.runId, "worker", 60_000)).toBeNull();
  const ready = await service.parse(owner, sessionId, a.id, 1, "utf-16le");
  expect(ready.status).toBe("ready");
  await store.refreshWaitingResources();
  expect(await store.claimRun(receipt.runId, "worker", 60_000)).not.toBeNull();
  expect((await store.readSnapshot(owner, sessionId)).messages).toHaveLength(1);
});
