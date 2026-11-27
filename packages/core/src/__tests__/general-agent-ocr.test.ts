import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import sharp from "sharp";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { GeneralAttachmentService } from "../agent/general/attachments.js";
import { GeneralAgentStore } from "../db/general-agent-store.js";

let pool: Pool;
let root: string;
let service: GeneralAttachmentService;
let store: GeneralAgentStore;
const model = { service: "fixture-vision", model: "exact-vision-model" };
beforeAll(async () => {
  const url = new URL(process.env.SKOOB_DATABASE_URL!);
  expect(url.searchParams.get("options")).toContain("search_path=");
  pool = new Pool({ connectionString: url.toString() });
  root = await mkdtemp(join(tmpdir(), "skoob-general-ocr-"));
  service = new GeneralAttachmentService(pool, root);
  store = new GeneralAgentStore(pool);
});
afterAll(async () => { await pool?.end(); if (root) await rm(root, { recursive: true, force: true }); });

// Real three-page PDF: selectable text on pages 1/3, vector pixels on page 2.
// The controlled recognizer below tests transport/storage, not OCR model quality.
function pdf(contents: string[]): Buffer {
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", `<< /Type /Pages /Kids [${contents.map((_, i) => `${4 + i * 2} 0 R`).join(" ")}] /Count ${contents.length} >>`, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
  for (const [i, content] of contents.entries()) {
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`);
    objects.push(`<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`);
  }
  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (const [i, object] of objects.entries()) { offsets.push(Buffer.byteLength(body)); body += `${i + 1} 0 obj\n${object}\nendobj\n`; }
  const xref = Buffer.byteLength(body);
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(at => `${String(at).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body);
}
const vector = "0 0 0 rg 40 40 180 180 re f";
async function fixture(contents = ["BT /F1 12 Tf 20 200 Td (RAIN-SEVEN) Tj ET", vector, "BT /F1 12 Tf 20 200 Td (RED-LAMP) Tj ET"]) {
  const owner = randomUUID();
  const sessionId = (await store.createSession(owner, randomUUID())).sessionId;
  const bytes = pdf(contents);
  async function* stream() { yield bytes; }
  const attachment = await service.upload(owner, sessionId, { clientUploadId: randomUUID(), filename: "原创扫描.pdf", stream: stream() });
  await service.parse(owner, sessionId, attachment.id, 1);
  return { owner, sessionId, id: attachment.id, bytes };
}

it("renders real page pixels, preserves original bytes and returns exact page spans after OCR", async () => {
  const f = await fixture();
  const recognize = vi.fn(async (page: { pageNumber: number; bytes: Uint8Array; mimeType: string; width: number; height: number }) => {
    expect(page).toMatchObject({ pageNumber: 2, mimeType: "image/png", width: 600, height: 600 });
    const decoded = sharp(page.bytes);
    expect(await decoded.metadata()).toMatchObject({ width: 600, height: 600, format: "png" });
    const stats = await decoded.stats();
    expect(stats.channels[0]!.min).toBe(0);
    expect(stats.channels[0]!.max).toBe(255);
    return { text: "第二章 盐塔\n沈星🌙看见[无法辨认]蓝鹊。", uncertain: true };
  });
  const ready = await service.recognizePages(f.owner, f.sessionId, f.id, 1, { model, recognize });
  expect(ready).toMatchObject({ status: "ready", ocrPages: [2], ocrCompletedPages: [2], ocrUncertainPages: [2] });
  expect(recognize).toHaveBeenCalledTimes(1);
  const read = await service.read(f.owner, f.sessionId, { attachmentId: f.id, revision: 1 });
  expect(read.text).toContain("RAIN-SEVEN");
  expect(read.text).toContain("RED-LAMP");
  expect(read.text).toContain("沈星🌙");
  for (const [page, phrase] of [[1, "RAIN-SEVEN"], [2, "蓝鹊"], [3, "RED-LAMP"]] as const) {
    const found = await service.search(f.owner, f.sessionId, { attachmentId: f.id, revision: 1, query: phrase });
    expect(found.matches).toHaveLength(1);
    const match = found.matches[0]!;
    expect(match.span.page).toBe(page);
    expect(Array.from(read.text).slice(match.span.start, match.span.end).join("")).toBe(match.text);
  }
  expect(Buffer.from((await service.original(f.owner, f.sessionId, f.id, 1)).bytes)).toEqual(f.bytes);
  await expect(service.recognizePages("stranger", f.sessionId, f.id, 1, { model, recognize })).rejects.toMatchObject({ code: "NOT_FOUND" });
  const other = (await store.createSession(f.owner, randomUUID())).sessionId;
  await expect(service.recognizePages(f.owner, other, f.id, 1, { model, recognize })).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(JSON.stringify(ready)).not.toContain("storage_key");
});

it("persists completed pages, resumes after service recreation and retries only the failed page", async () => {
  const f = await fixture([vector, vector, vector]);
  const called: number[] = [];
  const recognize = async (page: { pageNumber: number }) => { called.push(page.pageNumber); return { text: `第 ${page.pageNumber} 页：雨桥🌙`, uncertain: false }; };
  const first = await service.recognizePages(f.owner, f.sessionId, f.id, 1, { model, recognize });
  expect(first).toMatchObject({ status: "parsing", ocrCompletedPages: [1] });
  const recreated = new GeneralAttachmentService(pool, root);
  const failed = await recreated.recognizePages(f.owner, f.sessionId, f.id, 1, { model, recognize: async page => {
    called.push(page.pageNumber); throw new Error("private upstream failure");
  } });
  expect(failed).toMatchObject({ status: "failed", ocrCompletedPages: [1], error: { code: "OCR_FAILED" } });
  expect(JSON.stringify(failed)).not.toContain("private upstream");
  expect((await recreated.parse(f.owner, f.sessionId, f.id, 1)).status).toBe("parsing");
  const ready = await recreated.recognizePages(f.owner, f.sessionId, f.id, 1, { model, maxPages: 2, recognize });
  expect(ready).toMatchObject({ status: "ready", ocrCompletedPages: [1, 2, 3] });
  expect(called).toEqual([1, 2, 2, 3]);
  const db = await pool.query("SELECT metadata FROM agent_attachment WHERE slug=$1", [f.id]);
  expect(db.rows[0].metadata.ocrResults[1].model).toEqual(model);
  expect(db.rows[0].metadata.ocrToken).toBeUndefined();
});

it("fences competing OCR calls and discards a result returned after cancellation", async () => {
  const f = await fixture([vector]);
  const controller = new AbortController();
  let started!: () => void;
  const startedPromise = new Promise<void>(resolve => { started = resolve; });
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const first = service.recognizePages(f.owner, f.sessionId, f.id, 1, { model, signal: controller.signal, recognize: async () => {
    started(); await pending; return { text: "must not commit after stop", uncertain: false };
  } });
  await startedPromise;
  const duplicate = vi.fn(async () => ({ text: "duplicate", uncertain: false }));
  expect((await service.recognizePages(f.owner, f.sessionId, f.id, 1, { model, recognize: duplicate })).status).toBe("parsing");
  expect(duplicate).not.toHaveBeenCalled();
  controller.abort(); finish();
  expect(await first).toMatchObject({ status: "parsing", ocrCompletedPages: [] });
  expect((await service.recognizePages(f.owner, f.sessionId, f.id, 1, { model, recognize: duplicate })).status).toBe("ready");
  expect(duplicate).toHaveBeenCalledTimes(1);
});
