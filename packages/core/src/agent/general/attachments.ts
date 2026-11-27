import { createHash, randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import type { Pool } from "pg";
import { getDocumentProxy, renderPageAsImage } from "unpdf";
import { bookFs, type BookFs } from "../../state/book-fs.js";
import { GeneralAgentError } from "../../db/general-agent-events.js";
import { GENERAL_ATTACHMENT_MAX_BYTES, IdSchema, SourceSpanSchema, type SourceSpan, type AttachmentStatus, type ModelRef, type GeneralAttachment } from "./contracts.js";
import { DocumentError, parseDocument, segmentDocument } from "./document-parser.js";

export type { GeneralAttachment } from "./contracts.js";
interface AttachmentRow {
  id: string; revision: number; filename: string; mime_type: string; byte_length: string;
  status: AttachmentStatus; storage_key: string; sha256: string; metadata: Record<string, any>;
}
function publicAttachment(row: AttachmentRow): GeneralAttachment {
  const m = row.metadata;
  return { id: row.id, revision: row.revision, filename: row.filename, mimeType: row.mime_type,
    byteLength: Number(row.byte_length), status: row.status,
    ...(m.kind ? { kind: m.kind } : {}), ...(typeof m.charCount === "number" ? { charCount: m.charCount } : {}),
    ...(m.encoding ? { encoding: m.encoding } : {}), ...(m.ocrPages ? { ocrPages: m.ocrPages } : {}),
    ...(m.ocrResults ? {
      ocrCompletedPages: Object.keys(m.ocrResults).map(Number).sort((a, b) => a - b),
      ocrUncertainPages: Object.keys(m.ocrResults).filter(page => m.ocrResults[page].uncertain).map(Number).sort((a, b) => a - b),
    } : {}), ...(m.error ? { error: m.error } : {}) };
}

/** Owns immutable uploaded bytes. Client filenames are display values, never storage paths. */
export class GeneralAttachmentService {
  constructor(readonly pool: Pool, readonly root: string, private readonly files: BookFs = bookFs) {}

  private async requireSession(ownerId: string, sessionId: string) {
    IdSchema.parse(ownerId); IdSchema.parse(sessionId);
    const result = await this.pool.query("SELECT slug AS id FROM agent_session WHERE slug=$1 AND owner_user_id=$2 AND general_contract_version=1", [sessionId, ownerId]);
    if (!result.rowCount) throw new GeneralAgentError("NOT_FOUND", "会话不存在", 404);
  }
  private async owned(ownerId: string, sessionId: string, id: string, revision: number): Promise<AttachmentRow> {
    await this.requireSession(ownerId, sessionId);
    const result = await this.pool.query<AttachmentRow>("SELECT *, slug AS id FROM agent_attachment WHERE owner_id=$1 AND session_id=$2 AND slug=$3 AND revision=$4", [ownerId, sessionId, id, revision]);
    if (!result.rows[0]) throw new GeneralAgentError("NOT_FOUND", "附件不存在", 404);
    return result.rows[0];
  }
  async list(ownerId: string, sessionId: string): Promise<GeneralAttachment[]> {
    await this.requireSession(ownerId, sessionId);
    const result = await this.pool.query<AttachmentRow>("SELECT *, slug AS id FROM agent_attachment WHERE owner_id=$1 AND session_id=$2 ORDER BY created_at,slug", [ownerId, sessionId]);
    return result.rows.map(publicAttachment);
  }
  async get(ownerId: string, sessionId: string, id: string, revision: number) {
    return publicAttachment(await this.owned(ownerId, sessionId, id, revision));
  }

  async upload(ownerId: string, sessionId: string, input: {
    clientUploadId: string; filename: string; stream: AsyncIterable<Uint8Array>; encoding?: string;
  }): Promise<GeneralAttachment> {
    await this.requireSession(ownerId, sessionId);
    IdSchema.parse(input.clientUploadId);
    if (!input.filename.trim() || input.filename.length > 512) throw new GeneralAgentError("INVALID_FILENAME", "文件名不能为空或过长", 400);
    // Bound the stream before invoking the managed binary store (whose API accepts a buffer).
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of input.stream) {
      size += chunk.byteLength;
      if (size > GENERAL_ATTACHMENT_MAX_BYTES) throw new DocumentError("RESOURCE_LIMIT", "文件超过 80 MiB 上传限制");
      chunks.push(Buffer.from(chunk));
    }
    if (!size) throw new DocumentError("EMPTY_FILE", "文件为空，请选择有内容的文件");
    const bytes = Buffer.concat(chunks);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const id = randomUUID();
    const sessionKey = createHash("sha256").update(sessionId).digest("hex");
    const directory = resolve(this.root, "uploads", `general-${sessionKey}`, id);
    // Register the owner explicitly before the shared managed FS is used. Durable
    // workers do not rely on a live HTTP request's ambient identity for ownership.
    const workspace = await this.pool.query(`INSERT INTO workspace_root(domain,domain_id,owner_user_id,title)
      VALUES('uploads',$1,$2,'智能体附件') ON CONFLICT(domain,domain_id) DO UPDATE SET updated_at=now()
      WHERE workspace_root.owner_user_id=EXCLUDED.owner_user_id RETURNING domain_id`, [`general-${sessionKey}`, ownerId]);
    if (!workspace.rowCount) throw new GeneralAgentError("FORBIDDEN_RESOURCE", "附件存储空间不可访问", 403);
    const storageKey = join(directory, "original");
    const token = randomUUID();
    const metadata = { uploadToken: token, ...(input.encoding ? { requestedEncoding: input.encoding } : {}) };
    const register = (clientUploadId: string) => this.pool.query<AttachmentRow>(`INSERT INTO agent_attachment
      (slug,owner_id,session_id,client_upload_id,filename,mime_type,byte_length,storage_key,sha256,status,metadata)
      VALUES($1,$2,$3,$4,$5,'application/octet-stream',$6,$7,$8,'uploading',$9)
      ON CONFLICT(owner_id,session_id,client_upload_id) DO NOTHING RETURNING *, slug AS id`,
      [id, ownerId, sessionId, clientUploadId, input.filename, size, storageKey, sha256, metadata]);
    const findUpload = async (clientUploadId: string) => (await this.pool.query<AttachmentRow>(
      "SELECT *, slug AS id FROM agent_attachment WHERE owner_id=$1 AND session_id=$2 AND client_upload_id=$3",
      [ownerId, sessionId, clientUploadId])).rows[0]!;
    const result = await register(input.clientUploadId);
    let row = result.rows[0];
    if (!row) {
      row = await findUpload(input.clientUploadId);
      if (row.sha256 !== sha256 || row.filename !== input.filename) {
        // A changed selection is another immutable attachment, never a rejected
        // upload or an overwrite of bytes already referenced by a conversation.
        // The version key also lets concurrent retries reuse that new record.
        const versionKey = `replacement:${createHash("sha256").update(JSON.stringify([input.clientUploadId, input.filename, sha256])).digest("hex")}`;
        row = (await register(versionKey)).rows[0] ?? await findUpload(versionKey);
      }
      if (row.id !== id) {
        const retry = await this.pool.query<AttachmentRow>(`UPDATE agent_attachment SET status='uploading',metadata=$2,updated_at=now()
          WHERE slug=$1 AND ((status='failed' AND metadata->>'failureStage'='storage') OR (status='uploading' AND updated_at<now()-interval '10 minutes')) RETURNING *, slug AS id`, [row.id, metadata]);
        if (!retry.rows[0]) return publicAttachment(row);
        row = retry.rows[0];
      }
    }
    try {
      await this.files.mkdir(join(row.storage_key, ".."), { recursive: true });
      await this.files.writeFileBinary(row.storage_key, bytes);
      const saved = await this.files.readFileBinary(row.storage_key);
      if (createHash("sha256").update(saved).digest("hex") !== sha256) throw new Error("Stored bytes do not match uploaded bytes");
      const updated = await this.pool.query<AttachmentRow>(`UPDATE agent_attachment SET status='stored',updated_at=now()
        WHERE slug=$1 AND status='uploading' AND metadata->>'uploadToken'=$2 RETURNING *, slug AS id`, [row.id, token]);
      if (!updated.rows[0]) throw new GeneralAgentError("UPLOAD_SUPERSEDED", "上传执行权已变更");
      return publicAttachment(updated.rows[0]);
    } catch (error) {
      await this.pool.query(`UPDATE agent_attachment SET status='failed',metadata=metadata || $3::jsonb,updated_at=now()
        WHERE slug=$1 AND status='uploading' AND metadata->>'uploadToken'=$2`, [row.id, token, JSON.stringify({
        failureStage: "storage", error: { code: "STORAGE_FAILED", message: "附件保存失败，请重试上传" },
      })]);
      throw error;
    }
  }

  async parse(ownerId: string, sessionId: string, id: string, revision: number, encoding?: string): Promise<GeneralAttachment> {
    const original = await this.owned(ownerId, sessionId, id, revision);
    if (original.status === "ready") return publicAttachment(original);
    if (original.status === "failed" && original.metadata.failureStage === "ocr") {
      await this.pool.query("UPDATE agent_attachment SET status='parsing',metadata=metadata-'error'-'ocrToken',updated_at=now() WHERE slug=$1 AND revision=$2 AND status='failed'", [id, revision]);
      return this.get(ownerId, sessionId, id, revision);
    }
    const token = randomUUID();
    const acquired = await this.pool.query<AttachmentRow>(`UPDATE agent_attachment SET status='parsing',
      metadata=(metadata-'error') || $3::jsonb,updated_at=now()
      WHERE slug=$1 AND revision=$2 AND (status='stored' OR (status='failed' AND metadata->>'failureStage'='parse')
        OR (status='parsing' AND metadata->>'parsePhase'='text' AND updated_at<now()-interval '10 minutes')) RETURNING *, slug AS id`,
      [id, revision, JSON.stringify({ parseToken: token, parsePhase: "text", ...(encoding ? { requestedEncoding: encoding } : {}) })]);
    const row = acquired.rows[0];
    if (!row) return this.get(ownerId, sessionId, id, revision);
    try {
      const bytes = await this.files.readFileBinary(row.storage_key);
      if (createHash("sha256").update(bytes).digest("hex") !== row.sha256) throw new DocumentError("PARSE_FAILED", "原文件校验失败，请重新上传");
      const document = await parseDocument({ filename: row.filename, bytes, encoding: row.metadata.requestedEncoding });
      const canonicalKey = join(row.storage_key, "..", `parsed-${token}`, "canonical.txt");
      await this.files.mkdir(join(canonicalKey, "..", "segments"), { recursive: true });
      await this.files.writeFile(canonicalKey, document.text);
      const chars = Array.from(document.text);
      const segments: { span: SourceSpan; textKey: string }[] = [];
      for (const [ordinal, segment] of document.segments.entries()) {
        const textKey = join(canonicalKey, "..", "segments", `${ordinal}.txt`);
        await this.files.writeFile(textKey, chars.slice(segment.start, segment.end).join(""));
        segments.push({ textKey, span: SourceSpanSchema.parse({ attachmentId: id, revision, start: segment.start, end: segment.end,
          ...(segment.page ? { page: segment.page } : {}), ...(segment.chapterId ? { chapterId: segment.chapterId } : {}) }) });
      }
      const db = await this.pool.connect();
      try {
        await db.query("BEGIN");
        const locked = await db.query("SELECT slug AS id FROM agent_attachment WHERE slug=$1 AND revision=$2 AND status='parsing' AND metadata->>'parseToken'=$3 FOR UPDATE", [id, revision, token]);
        if (!locked.rowCount) throw new GeneralAgentError("PARSE_SUPERSEDED", "解析执行权已变更");
        for (const [ordinal, segment] of segments.entries()) {
          await db.query(`INSERT INTO agent_attachment_segment(attachment_id,revision,ordinal,span,text_key,metadata)
            VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(attachment_id,revision,ordinal) DO UPDATE SET span=EXCLUDED.span,text_key=EXCLUDED.text_key,metadata=EXCLUDED.metadata`,
            [id, revision, ordinal, segment.span, segment.textKey, { title: document.segments[ordinal]?.title ?? "正文" }]);
        }
        await db.query(`UPDATE agent_attachment SET status=$2,mime_type=$3,metadata=$4,updated_at=now() WHERE slug=$1`,
          [id, document.ocrPages.length ? "parsing" : "ready", document.mimeType, { ...row.metadata,
            kind: document.kind, encoding: document.encoding, charCount: chars.length, canonicalKey,
            ocrPages: document.ocrPages, parsePhase: document.ocrPages.length ? "ocr" : "complete", segmentCount: segments.length }]);
        await db.query("COMMIT");
      } catch (error) { await db.query("ROLLBACK"); throw error; }
      finally { db.release(); }
    } catch (error) {
      const failure = error instanceof DocumentError ? { code: error.code, message: error.message }
        : { code: "PARSE_FAILED", message: "附件解析失败，请重试" };
      await this.pool.query(`UPDATE agent_attachment SET status='failed',metadata=metadata || $3::jsonb,updated_at=now()
        WHERE slug=$1 AND status='parsing' AND metadata->>'parseToken'=$2`, [id, token, JSON.stringify({ failureStage: "parse", error: failure })]);
    }
    return this.get(ownerId, sessionId, id, revision);
  }

  async recognizePages(ownerId: string, sessionId: string, id: string, revision: number, options: {
    model: ModelRef; signal?: AbortSignal; maxPages?: number;
    recognize: (page: { pageNumber: number; bytes: Uint8Array; mimeType: "image/png"; width: number; height: number }, signal?: AbortSignal) => Promise<{ text: string; uncertain: boolean; usage?: Record<string, unknown> }>;
  }): Promise<GeneralAttachment> {
    await this.owned(ownerId, sessionId, id, revision);
    const token = randomUUID();
    const acquired = await this.pool.query<AttachmentRow>(`UPDATE agent_attachment SET
      metadata=jsonb_set(metadata || jsonb_build_object('ocrToken',$3::text),'{ocrResults}',coalesce(metadata->'ocrResults','{}'::jsonb)),updated_at=now()
      WHERE slug=$1 AND revision=$2 AND status='parsing' AND metadata->>'parsePhase'='ocr'
      AND (NOT metadata ? 'ocrToken' OR updated_at<now()-interval '5 minutes') RETURNING *, slug AS id`, [id, revision, token]);
    const row = acquired.rows[0];
    if (!row) return this.get(ownerId, sessionId, id, revision);
    let pdf: Awaited<ReturnType<typeof getDocumentProxy>> | undefined;
    try {
      options.signal?.throwIfAborted();
      const bytes = await this.files.readFileBinary(row.storage_key);
      if (createHash("sha256").update(bytes).digest("hex") !== row.sha256) throw new GeneralAgentError("STORAGE_INTEGRITY", "扫描文件原件校验失败");
      pdf = await getDocumentProxy(new Uint8Array(bytes));
      const pages = row.metadata.ocrPages as number[];
      const results = row.metadata.ocrResults as Record<string, { key: string; sha256: string; model: ModelRef; uncertain: boolean }>;
      const maxPages = Math.max(1, Math.min(options.maxPages ?? 1, 20));
      for (const pageNumber of pages.filter(page => !results[page]).slice(0, maxPages)) {
        options.signal?.throwIfAborted();
        const page = await pdf.getPage(pageNumber);
        const viewport = page.getViewport({ scale: 1 });
        const scale = Math.min(2, 2048 / Math.max(viewport.width, viewport.height));
        if (!Number.isFinite(scale) || scale <= 0) throw new GeneralAgentError("INVALID_IMAGE", "PDF 页面尺寸无效");
        const rendered = await renderPageAsImage(pdf, pageNumber, { scale, canvasImport: () => import("@napi-rs/canvas") });
        page.cleanup();
        options.signal?.throwIfAborted();
        const recognized = await options.recognize({ pageNumber, bytes: new Uint8Array(rendered), mimeType: "image/png",
          width: Math.ceil(viewport.width * scale), height: Math.ceil(viewport.height * scale) }, options.signal);
        options.signal?.throwIfAborted();
        if (typeof recognized.text !== "string" || recognized.text.length > 200_000 || typeof recognized.uncertain !== "boolean") throw new GeneralAgentError("OCR_INVALID_RESULT", "识别结果格式或长度无效");
        const sha256 = createHash("sha256").update(recognized.text).digest("hex");
        const key = join(row.storage_key, "..", "ocr", String(pageNumber), sha256);
        await this.files.mkdir(join(key, ".."), { recursive: true }); await this.files.writeFile(key, recognized.text);
        const saved = await this.files.readFile(key, "utf8");
        if (createHash("sha256").update(saved).digest("hex") !== sha256) throw new GeneralAgentError("STORAGE_INTEGRITY", "扫描页识别结果保存失败");
        options.signal?.throwIfAborted();
        const result = { key, sha256, model: options.model, uncertain: recognized.uncertain, ...(recognized.usage ? { usage: recognized.usage } : {}) };
        const updated = await this.pool.query(`UPDATE agent_attachment SET metadata=jsonb_set(metadata,$3::text[],$4::jsonb),updated_at=now()
          WHERE slug=$1 AND status='parsing' AND metadata->>'ocrToken'=$2 RETURNING slug AS id`, [id, token, ["ocrResults", String(pageNumber)], JSON.stringify(result)]);
        if (!updated.rowCount) throw new GeneralAgentError("PARSE_SUPERSEDED", "扫描页识别执行权已变化");
        results[pageNumber] = result;
      }
      if (pages.some(page => !results[page])) return await this.get(ownerId, sessionId, id, revision);
      // Rebuild offsets in page order; existing PDF text and OCR share one immutable
      // parsed snapshot so every reported span can be resolved to its real page.
      const originalText = Array.from(await this.files.readFile(row.metadata.canonicalKey, "utf8"));
      const old = await this.pool.query("SELECT span FROM agent_attachment_segment WHERE attachment_id=$1 AND revision=$2 AND ordinal<$3 ORDER BY ordinal", [id, revision, row.metadata.segmentCount]);
      const texts: string[] = []; const segments: { span: SourceSpan; key: string; title: string }[] = [];
      let offset = 0;
      const canonicalKey = join(row.storage_key, "..", `recognized-${token}`, "canonical.txt");
      await this.files.mkdir(join(canonicalKey, "..", "segments"), { recursive: true });
      for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
        let text: string;
        if (results[pageNumber]) {
          const result = results[pageNumber]!;
          text = await this.files.readFile(result.key, "utf8");
          if (createHash("sha256").update(text).digest("hex") !== result.sha256) throw new GeneralAgentError("STORAGE_INTEGRITY", "已保存的扫描页识别内容校验失败");
          text += "\n";
        } else text = old.rows.filter(item => item.span.page === pageNumber).map(item => originalText.slice(item.span.start, item.span.end).join("")).join("");
        const characters = Array.from(text);
        if (offset + characters.length > 8_000_000) throw new GeneralAgentError("RESOURCE_LIMIT", "识别后的文字总量超过处理上限");
        for (const segment of segmentDocument(text, pageNumber, offset)) {
          const key = join(canonicalKey, "..", "segments", `${segments.length}.txt`);
          await this.files.writeFile(key, characters.slice(segment.start - offset, segment.end - offset).join(""));
          segments.push({ key, title: segment.title ?? `第 ${pageNumber} 页`, span: SourceSpanSchema.parse({ attachmentId: id, revision,
            start: segment.start, end: segment.end, page: pageNumber, chapterId: segment.chapterId }) });
        }
        texts.push(text); offset += characters.length;
      }
      await this.files.writeFile(canonicalKey, texts.join(""));
      options.signal?.throwIfAborted();
      const db = await this.pool.connect();
      try {
        await db.query("BEGIN");
        const locked = await db.query("SELECT slug AS id FROM agent_attachment WHERE slug=$1 AND revision=$2 AND status='parsing' AND metadata->>'ocrToken'=$3 FOR UPDATE", [id, revision, token]);
        if (!locked.rowCount) throw new GeneralAgentError("PARSE_SUPERSEDED", "扫描页识别执行权已变化");
        for (const [ordinal, segment] of segments.entries()) await db.query(`INSERT INTO agent_attachment_segment(attachment_id,revision,ordinal,span,text_key,metadata)
          VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(attachment_id,revision,ordinal) DO UPDATE SET span=EXCLUDED.span,text_key=EXCLUDED.text_key,metadata=EXCLUDED.metadata`,
          [id, revision, ordinal, segment.span, segment.key, { title: segment.title, ...(results[segment.span.page!] ? { ocr: true, uncertain: results[segment.span.page!]!.uncertain } : {}) }]);
        await db.query("UPDATE agent_attachment SET status='ready',metadata=(metadata-'error'-'ocrToken') || $2::jsonb,updated_at=now() WHERE slug=$1", [id,
          JSON.stringify({ canonicalKey, charCount: offset, segmentCount: segments.length, parsePhase: "complete" })]);
        await db.query("COMMIT");
      } catch (error) { await db.query("ROLLBACK"); throw error; }
      finally { db.release(); }
    } catch (error) {
      if (!options.signal?.aborted) await this.pool.query(`UPDATE agent_attachment SET status='failed',metadata=(metadata-'ocrToken') || $3::jsonb,updated_at=now()
        WHERE slug=$1 AND status='parsing' AND metadata->>'ocrToken'=$2`, [id, token, JSON.stringify({ failureStage: "ocr",
        error: error instanceof GeneralAgentError ? { code: error.code, message: error.message } : { code: "OCR_FAILED", message: "扫描页识别失败，已完成页保留，可重试" } })]);
    } finally {
      try { await pdf?.destroy(); }
      finally { await this.pool.query("UPDATE agent_attachment SET metadata=metadata-'ocrToken' WHERE slug=$1 AND metadata->>'ocrToken'=$2", [id, token]); }
    }
    return this.get(ownerId, sessionId, id, revision);
  }

  async original(ownerId: string, sessionId: string, id: string, revision: number): Promise<{ attachment: GeneralAttachment; bytes: Uint8Array }> {
    const row = await this.owned(ownerId, sessionId, id, revision);
    if (row.status === "uploading") throw new GeneralAgentError("RESOURCE_NOT_READY", "附件尚未保存完成");
    const bytes = await this.files.readFileBinary(row.storage_key);
    if (createHash("sha256").update(bytes).digest("hex") !== row.sha256) throw new GeneralAgentError("STORAGE_INTEGRITY", "附件原件校验失败，请重新上传");
    return { attachment: publicAttachment(row), bytes };
  }

  async outline(ownerId: string, sessionId: string, id: string, revision: number) {
    const row = await this.owned(ownerId, sessionId, id, revision);
    const result = await this.pool.query("SELECT ordinal,span,metadata FROM agent_attachment_segment WHERE attachment_id=$1 AND revision=$2 AND ordinal<$3 ORDER BY ordinal", [id, revision, row.metadata.segmentCount ?? 0]);
    return { attachment: publicAttachment(row), sections: result.rows.map(segment => ({ ordinal: segment.ordinal,
      title: segment.metadata.title as string, span: SourceSpanSchema.parse(segment.span) })) };
  }

  async read(ownerId: string, sessionId: string, input: { attachmentId: string; revision: number; chapterId?: string; cursor?: number; maxChars?: number }) {
    const row = await this.owned(ownerId, sessionId, input.attachmentId, input.revision);
    if (row.status !== "ready") throw new GeneralAgentError("RESOURCE_NOT_READY", "附件正在处理或需要重试");
    if (row.metadata.kind === "image") throw new GeneralAgentError("IMAGE_REQUIRES_VISION", "请使用图片识别工具读取图片内容");
    const start = input.cursor ?? 0;
    const maxChars = input.maxChars ?? 12_000;
    if (!Number.isInteger(start) || start < 0 || !Number.isInteger(maxChars) || maxChars < 1 || maxChars > 24_000) throw new GeneralAgentError("INVALID_CURSOR", "读取位置或长度无效", 400);
    const result = await this.pool.query(`SELECT span,text_key FROM agent_attachment_segment WHERE attachment_id=$1 AND revision=$2 AND ordinal<$5
      AND ($3::text IS NULL OR span->>'chapterId'=$3) AND (span->>'end')::integer>$4 ORDER BY ordinal`,
      [row.id, row.revision, input.chapterId ?? null, start, row.metadata.segmentCount]);
    let text = "";
    let remaining = maxChars;
    const citations: SourceSpan[] = [];
    let nextCursor: number | null = null;
    for (const segment of result.rows) {
      const span = SourceSpanSchema.parse(segment.span);
      const from = Math.max(span.start, start);
      if (!remaining) { nextCursor = from; break; }
      const chars = Array.from(await this.files.readFile(segment.text_key));
      const take = Math.min(remaining, span.end - from);
      text += chars.slice(from - span.start, from - span.start + take).join("");
      citations.push({ ...span, start: from, end: from + take });
      remaining -= take;
      if (from + take < span.end) { nextCursor = from + take; break; }
    }
    if (input.chapterId && !result.rowCount && start === 0) throw new GeneralAgentError("NOT_FOUND", "章节不存在", 404);
    return { attachmentId: row.id, revision: row.revision, text, citations, truncated: nextCursor !== null, nextCursor };
  }

  async search(ownerId: string, sessionId: string, input: { attachmentId: string; revision: number; query: string; cursor?: number; limit?: number }) {
    const row = await this.owned(ownerId, sessionId, input.attachmentId, input.revision);
    if (row.status !== "ready") throw new GeneralAgentError("RESOURCE_NOT_READY", "附件正在处理或需要重试");
    const limit = input.limit ?? 10;
    const cursor = input.cursor ?? 0;
    if (!input.query.trim() || Array.from(input.query).length > 200 || !Number.isInteger(cursor) || cursor < 0 || !Number.isInteger(limit) || limit < 1 || limit > 50) throw new GeneralAgentError("INVALID_SEARCH", "搜索词或分页参数无效", 400);
    const result = await this.pool.query("SELECT ordinal,span,text_key FROM agent_attachment_segment WHERE attachment_id=$1 AND revision=$2 AND ordinal>=$3 AND ordinal<$4 ORDER BY ordinal", [row.id, row.revision, cursor, row.metadata.segmentCount ?? 0]);
    const matches: { text: string; span: SourceSpan }[] = [];
    let nextCursor: number | null = null;
    let searchedSegments = 0;
    for (const segment of result.rows) {
      if (matches.length >= limit || searchedSegments >= 100) { nextCursor = segment.ordinal; break; }
      searchedSegments++;
      const text = await this.files.readFile(segment.text_key);
      const position = text.indexOf(input.query);
      if (position === -1) continue;
      const chars = Array.from(text);
      const at = Array.from(text.slice(0, position)).length;
      const from = Math.max(0, at - 120);
      const end = Math.min(chars.length, at + Array.from(input.query).length + 120);
      const span = SourceSpanSchema.parse(segment.span);
      matches.push({ text: chars.slice(from, end).join(""), span: { ...span, start: span.start + from, end: span.start + end } });
    }
    return { attachmentId: row.id, revision: row.revision, matches, searchedSegments,
      scope: "每个匹配分段返回首处匹配；需继续读取上下文，不能据此声称已完成全书分析", truncated: nextCursor !== null, nextCursor };
  }
}
