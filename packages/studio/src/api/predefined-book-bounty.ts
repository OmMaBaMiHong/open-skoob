import { createHash, randomInt, randomUUID } from "node:crypto";
import { z } from "zod";
import { executionModelRequest } from "./execution-model.js";
import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { ChapterMetaSchema, ingestTianwangSource } from "@skoob/core";
import { deconstructionCompletedSql, queryStrict, readAnalysisFile, readSourceRow, withDeconstructionRequestLock, assertDeconstructionRecordActive } from "@skoob/core/db";
import { TIANWANG_CATALOG } from "../data/tianwang-catalog.js";
import { featureAllowedForRequest, identityOf } from "./auth-context.js";
import { isLocalService } from "./runtime-env.js";
import { CloudLedgerUnavailable, cloudLedgerRequest } from "./ledger-cloud.js";
import type { StudioTianwangRuntime } from "./tianwang-runtime.js";
import { tianwangSourceWriter } from "./tianwang-source-io.js";
import { verifyPredefinedBook } from "./predefined-book-verification.js";
import { payPredefinedReward, quotePredefinedReward } from "./sub2api-balance.js";
import { rewardStrategyOf } from "./template-reward-strategy.js";

export async function seedPredefinedBounties(): Promise<number> {
  // 台账唯一事实源在云端；客户端形态不登记本地台账。
  if (isLocalService()) return 0;
  const books = TIANWANG_CATALOG.authors.flatMap(author =>
    author.books.map(book => ({ slug: book.slug, title: book.title, author: author.name })));
  const rows = await queryStrict<{ asset_id: string }>(
    `INSERT INTO predefined_book_bounty(asset_id)
     SELECT a.id FROM asset a
     JOIN jsonb_to_recordset($1::jsonb) AS p(slug text,title text,author text)
       ON a.slug=p.slug AND a.title=p.title AND a.author=p.author
     WHERE a.type='book' AND (a.creator_user_id IS NULL OR a.creator_user_id='system')
       AND a.visibility='public' AND a.blob_key IS NULL
     ON CONFLICT (asset_id) DO NOTHING RETURNING asset_id`, [JSON.stringify(books)]);
  return rows.length;
}

export async function predefinedBountyBooks(signal?: AbortSignal) {
  if (isLocalService()) {
    const { status, body } = await cloudLedgerRequest("/api/v1/platform/reward-tasks", { signal });
    if (status !== 200) throw new CloudLedgerUnavailable(body?.error?.message);
    return body.tasks as { id: string; slug: string; title: string; author: string; claimed: boolean }[];
  }
  const rows = await queryStrict<{ id: string; slug: string; title: string; author: string; claimed: boolean }>(
    `SELECT a.id::text,a.slug,a.title,a.author,(b.winner_source_id IS NOT NULL) AS claimed
     FROM predefined_book_bounty b JOIN asset a ON a.id=b.asset_id
     WHERE a.type='book' AND (a.creator_user_id IS NULL OR a.creator_user_id='system') AND a.visibility='public'`, []);
  return rows.filter(row => TIANWANG_CATALOG.authors.some(author => author.name === row.author
    && author.books.some(book => book.slug === row.slug && book.title === row.title)));
}

export async function bountyState(slug: string, userId: string) {
  if (isLocalService()) {
    const { status, body } = await cloudLedgerRequest(`/api/v1/platform/reward-state?sourceId=${encodeURIComponent(slug)}`);
    if (status !== 200) throw new CloudLedgerUnavailable(body?.error?.message);
    return (body.bounty ?? undefined) as { amountYuan: number; status: string } | undefined;
  }
  const [row] = await queryStrict<{ winner_source_id: string | null; winner_user_id: string | null; paid_at: Date | null }>(
    `SELECT b.winner_source_id,b.winner_user_id,b.paid_at FROM predefined_book_verification v
     JOIN predefined_book_bounty b ON b.asset_id=v.asset_id WHERE v.source_id=$1 AND v.user_id=$2 AND v.verified_at IS NOT NULL`, [slug, userId]);
  if (!row) return undefined;
  const status = !row.winner_source_id ? "eligible" : row.winner_source_id !== slug || row.winner_user_id !== userId ? "taken" : row.paid_at ? "paid" : "pending";
  // 金额唯一事实源在悬赏策略（template-reward-strategy），此处不再硬编码。
  return { amountYuan: rewardStrategyOf("book").bountyYuan, status };
}

/** 完成/公开事实：云端形态读本机拆书状态写验证行；客户端形态上报云端。 */
export async function reportBookFacts(slug: string, userId: string): Promise<void> {
  const source = await readSourceRow(slug);
  if (!source) return;
  const [row] = await queryStrict<{ ready: boolean; public: boolean }>(
    `SELECT (${deconstructionCompletedSql("bc")}) AS ready,
       (SELECT a.visibility='public' FROM asset a WHERE a.id=bc.asset_id) AS public
     FROM book_catalog bc WHERE bc.slug=$1 AND bc.deconstructed_by=$2`, [slug, userId]);
  const facts = { sourceId: slug, sourceSha256: source.canonicalSha256, chapterCount: source.chapterCount,
    completed: Boolean(row?.ready), public: Boolean(row?.public) };
  if (isLocalService()) {
    const { status, body } = await cloudLedgerRequest("/api/v1/platform/reward-report", { method: "POST", body: facts });
    if (status !== 200) throw new CloudLedgerUnavailable(body?.error?.message);
    return;
  }
  await queryStrict(`UPDATE predefined_book_verification SET
    completed_at=CASE WHEN $3 THEN now() ELSE NULL END,
    public_at=CASE WHEN $4 THEN now() ELSE NULL END
    WHERE source_id=$1 AND user_id=$2 AND source_sha256=$5 AND chapter_count=$6 AND verified_at IS NOT NULL`,
  [slug, userId, facts.completed, facts.public, facts.sourceSha256, facts.chapterCount]);
}

/** The first valid completed/public claim wins atomically. The source proof is never client supplied. */
export async function claimPredefinedBounty(slug: string, userId: string) {
  if (!/^[1-9]\d*$/u.test(userId) || !Number.isSafeInteger(Number(userId))) throw new Error("领奖需要有效的中转站账号。");
  if (isLocalService()) {
    await reportBookFacts(slug, userId);
    const { status, body } = await cloudLedgerRequest(`/api/v1/deconstructions/${encodeURIComponent(slug)}/reward`, { method: "POST" });
    if (status === 200) return body.bounty as { amountYuan: number; status: string };
    throw new Error(body?.error?.message ?? "尚未满足领奖条件。");
  }
  await reportBookFacts(slug, userId);
  await queryStrict(`UPDATE predefined_book_bounty b SET winner_source_id=v.source_id,winner_user_id=v.user_id,
    redeem_code=$3,claimed_at=now() FROM predefined_book_verification v
    WHERE b.asset_id=v.asset_id AND b.winner_source_id IS NULL AND v.source_id=$1 AND v.user_id=$2
      AND v.verified_at IS NOT NULL AND v.completed_at IS NOT NULL AND v.public_at IS NOT NULL`,
  [slug, userId, `skoob-bounty-${randomUUID()}`]);
  const state = await bountyState(slug, userId);
  if (state?.status === "eligible") throw new Error("奖励要求核对过的原件全书拆完并公开，且原件不能变更。");
  if (state?.status !== "pending") return state;
  try {
    const [unpriced] = await queryStrict<{ credit_amount: string | null }>("SELECT credit_amount FROM predefined_book_bounty WHERE winner_source_id=$1 AND winner_user_id=$2", [slug, userId]);
    if (unpriced && !unpriced.credit_amount) {
      const quote = await quotePredefinedReward();
      await queryStrict("UPDATE predefined_book_bounty SET credit_amount=$3,gateway_origin=$4 WHERE winner_source_id=$1 AND winner_user_id=$2 AND credit_amount IS NULL", [slug, userId, quote.amount, quote.origin]);
    }
    const [reward] = await queryStrict<{ credit_amount: string; redeem_code: string; gateway_origin: string }>(
      "SELECT credit_amount,redeem_code,gateway_origin FROM predefined_book_bounty WHERE winner_source_id=$1 AND winner_user_id=$2 AND paid_at IS NULL", [slug, userId]);
    if (reward) {
      await payPredefinedReward({ userId, amount: Number(reward.credit_amount), code: reward.redeem_code, origin: reward.gateway_origin });
      await queryStrict("UPDATE predefined_book_bounty SET paid_at=now(),last_error=NULL WHERE winner_source_id=$1 AND winner_user_id=$2", [slug, userId]);
    }
  } catch {
    await queryStrict("UPDATE predefined_book_bounty SET last_error='中转站入账未确认，请重试到账' WHERE winner_source_id=$1 AND winner_user_id=$2 AND paid_at IS NULL", [slug, userId]);
  }
  return bountyState(slug, userId);
}

type VerificationBook = { id: string; title: string; author: string };
type ChapterIndexEntry = { number: number; fileName?: string; title: string };
type SourceFacts = { canonicalSha256: string; chapterCount: number };

function drawSampleNumbers(chapters: ChapterIndexEntry[]): number[] {
  const middle = randomInt(Math.max(1, Math.floor(chapters.length * 0.35)), Math.max(2, Math.min(chapters.length - 1, Math.ceil(chapters.length * 0.65))));
  const last = randomInt(Math.max(middle + 1, Math.floor(chapters.length * 0.75)), chapters.length);
  return [chapters[0]!.number, chapters[middle]!.number, chapters[last]!.number];
}

/** 抽样在云端抽（客户端形态把章节索引送上去）；本机验证行只是执行缓存，台账在云端。 */
async function drawBookVerification(book: VerificationBook, sourceId: string, source: SourceFacts, chapters: ChapterIndexEntry[], userId: string):
  Promise<{ alreadyVerified: true } | { alreadyVerified: false; sampleNumbers: number[] }> {
  const [proof] = await queryStrict<{ source_sha256: string; verified_at: Date | null }>("SELECT source_sha256,verified_at FROM predefined_book_verification WHERE source_id=$1 AND asset_id=$2 AND user_id=$3", [sourceId, book.id, userId]);
  if (proof?.verified_at && proof.source_sha256 === source.canonicalSha256) return { alreadyVerified: true };
  if (isLocalService()) {
    const { status, body } = await cloudLedgerRequest(`/api/v1/platform/reward-tasks/${book.id}/verification-start`, { method: "POST",
      body: { sourceId, sourceSha256: source.canonicalSha256, chapterCount: source.chapterCount,
        chapterIndex: chapters.map(chapter => ({ number: chapter.number, fileName: chapter.fileName ?? "", title: chapter.title })) } });
    if (status !== 200) throw new Error(body?.error?.message ?? "原件核对失败，请重试。");
    if (body.alreadyVerified) {
      await queryStrict(`INSERT INTO predefined_book_verification(source_id,asset_id,user_id,source_sha256,chapter_count,evidence,verified_at)
        VALUES ($1,$2,$3,$4,$5,'{}'::jsonb,now()) ON CONFLICT (source_id) DO UPDATE SET verified_at=now()`,
      [sourceId, book.id, userId, source.canonicalSha256, source.chapterCount]);
      return { alreadyVerified: true };
    }
    await queryStrict(`INSERT INTO predefined_book_verification(source_id,asset_id,user_id,source_sha256,chapter_count,evidence)
      VALUES ($1,$2,$3,$4,$5,$6::jsonb) ON CONFLICT (source_id) DO NOTHING`,
    [sourceId, book.id, userId, source.canonicalSha256, source.chapterCount, JSON.stringify({ sampleNumbers: body.sampleNumbers })]);
    return { alreadyVerified: false, sampleNumbers: body.sampleNumbers as number[] };
  }
  // Persist the draw before any web request: retries of this same source reuse the selected chapters.
  await queryStrict(`INSERT INTO predefined_book_verification(source_id,asset_id,user_id,source_sha256,chapter_count,evidence)
    VALUES ($1,$2,$3,$4,$5,$6::jsonb) ON CONFLICT (source_id) DO NOTHING`,
  [sourceId, book.id, userId, source.canonicalSha256, source.chapterCount, JSON.stringify({ sampleNumbers: drawSampleNumbers(chapters) })]);
  const [selection] = await queryStrict<{ evidence: { sampleNumbers: number[] } }>("SELECT evidence FROM predefined_book_verification WHERE source_id=$1 AND source_sha256=$2 AND verified_at IS NULL", [sourceId, source.canonicalSha256]);
  if (!selection) throw new Error("原件指纹已改变，请重新上传完整原件。");
  return { alreadyVerified: false, sampleNumbers: selection.evidence.sampleNumbers };
}

async function submitBookVerification(book: VerificationBook, sourceId: string, source: SourceFacts, samples: { number: number; title: string; content: string }[], userId: string): Promise<void> {
  if (isLocalService()) {
    const { status, body } = await cloudLedgerRequest(`/api/v1/platform/reward-tasks/${book.id}/verification-evidence`, { method: "POST",
      body: { sourceId, sourceSha256: source.canonicalSha256, samples } });
    if (status !== 200) throw new Error(body?.error?.message ?? "原件核对失败，请重试。");
    await queryStrict("UPDATE predefined_book_verification SET evidence=$2::jsonb,verified_at=now() WHERE source_id=$1 AND source_sha256=$3 AND user_id=$4", [sourceId, JSON.stringify(body.evidence), source.canonicalSha256, userId]);
    return;
  }
  const evidence = await verifyPredefinedBook(book, { chapters: samples, chapterCount: source.chapterCount });
  await queryStrict("UPDATE predefined_book_verification SET evidence=$2::jsonb,verified_at=now() WHERE source_id=$1 AND source_sha256=$3 AND user_id=$4", [sourceId, JSON.stringify({ ...evidence, sampleNumbers: samples.map(sample => sample.number) }), source.canonicalSha256, userId]);
}

export function registerPredefinedBountyRoutes(app: Hono, runtime?: StudioTianwangRuntime) {
  app.get("/api/v1/platform/reward-tasks", async c => c.json({ tasks: await predefinedBountyBooks() }));
  if (!isLocalService()) {
    const Sha = z.string().regex(/^[a-f0-9]{64}$/u);
    const Start = z.object({ sourceId: z.string().min(1), sourceSha256: Sha, chapterCount: z.number().int().positive(),
      chapterIndex: z.array(z.object({ number: z.number().int(), fileName: z.string(), title: z.string() })).min(3) }).strict();
    app.post("/api/v1/platform/reward-tasks/:assetId/verification-start", async c => {
      const { userId } = await identityOf(c);
      if (!userId) return c.json({ error: { code: "LOGIN_REQUIRED", message: "请先登录。" } }, 401);
      const book = (await predefinedBountyBooks()).find(item => item.id === c.req.param("assetId"));
      if (!book) return c.json({ error: { code: "BOUNTY_UNAVAILABLE", message: "此书不参加活动。" } }, 404);
      const parsed = Start.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) return c.json({ error: { code: "INVALID_INPUT", message: "请提供完整的原件章节索引。" } }, 400);
      const [proof] = await queryStrict<{ source_sha256: string; verified_at: Date | null }>("SELECT source_sha256,verified_at FROM predefined_book_verification WHERE source_id=$1 AND asset_id=$2 AND user_id=$3", [parsed.data.sourceId, book.id, userId]);
      if (proof?.verified_at && proof.source_sha256 === parsed.data.sourceSha256) return c.json({ alreadyVerified: true });
      const chapters = [...parsed.data.chapterIndex].sort((a, b) => a.number - b.number);
      await queryStrict(`INSERT INTO predefined_book_verification(source_id,asset_id,user_id,source_sha256,chapter_count,evidence)
        VALUES ($1,$2,$3,$4,$5,$6::jsonb) ON CONFLICT (source_id) DO NOTHING`,
      [parsed.data.sourceId, book.id, userId, parsed.data.sourceSha256, parsed.data.chapterCount, JSON.stringify({ sampleNumbers: drawSampleNumbers(chapters) })]);
      const [selection] = await queryStrict<{ evidence: { sampleNumbers: number[] } }>("SELECT evidence FROM predefined_book_verification WHERE source_id=$1 AND source_sha256=$2 AND verified_at IS NULL", [parsed.data.sourceId, parsed.data.sourceSha256]);
      if (!selection) return c.json({ error: { code: "VERIFICATION_CONFLICT", message: "原件指纹已改变，请重新上传完整原件。" } }, 409);
      return c.json({ sampleNumbers: selection.evidence.sampleNumbers });
    });
    const Evidence = z.object({ sourceId: z.string().min(1), sourceSha256: Sha,
      samples: z.array(z.object({ number: z.number().int(), title: z.string(), content: z.string().min(1) })).min(1) }).strict();
    app.post("/api/v1/platform/reward-tasks/:assetId/verification-evidence", async c => {
      const { userId } = await identityOf(c);
      if (!userId) return c.json({ error: { code: "LOGIN_REQUIRED", message: "请先登录。" } }, 401);
      const book = (await predefinedBountyBooks()).find(item => item.id === c.req.param("assetId"));
      if (!book) return c.json({ error: { code: "BOUNTY_UNAVAILABLE", message: "此书不参加活动。" } }, 404);
      const parsed = Evidence.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) return c.json({ error: { code: "INVALID_INPUT", message: "请提供抽样章节正文。" } }, 400);
      const [row] = await queryStrict<{ chapter_count: number }>("SELECT chapter_count FROM predefined_book_verification WHERE source_id=$1 AND asset_id=$2 AND user_id=$3 AND source_sha256=$4 AND verified_at IS NULL", [parsed.data.sourceId, book.id, userId, parsed.data.sourceSha256]);
      if (!row) return c.json({ error: { code: "VERIFICATION_CONFLICT", message: "原件指纹已改变或已核对，请重新上传。" } }, 409);
      const evidence = await verifyPredefinedBook(book, { chapters: parsed.data.samples, chapterCount: row.chapter_count });
      const merged = { ...evidence, sampleNumbers: parsed.data.samples.map(sample => sample.number) };
      await queryStrict("UPDATE predefined_book_verification SET evidence=$2::jsonb,verified_at=now() WHERE source_id=$1 AND source_sha256=$3 AND user_id=$4", [parsed.data.sourceId, JSON.stringify(merged), parsed.data.sourceSha256, userId]);
      return c.json({ evidence: merged });
    });
    const Report = z.object({ sourceId: z.string().min(1), sourceSha256: Sha, chapterCount: z.number().int().positive(),
      completed: z.boolean(), public: z.boolean() }).strict();
    app.post("/api/v1/platform/reward-report", async c => {
      const { userId } = await identityOf(c);
      if (!userId) return c.json({ error: { code: "LOGIN_REQUIRED", message: "请先登录。" } }, 401);
      const parsed = Report.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) return c.json({ error: { code: "INVALID_INPUT", message: "请提供原件指纹与完成/公开事实。" } }, 400);
      await queryStrict(`UPDATE predefined_book_verification SET
        completed_at=CASE WHEN $3 THEN now() ELSE NULL END,
        public_at=CASE WHEN $4 THEN now() ELSE NULL END
        WHERE source_id=$1 AND user_id=$2 AND source_sha256=$5 AND chapter_count=$6 AND verified_at IS NOT NULL`,
      [parsed.data.sourceId, userId, parsed.data.completed, parsed.data.public, parsed.data.sourceSha256, parsed.data.chapterCount]);
      return c.json({ bounty: (await bountyState(parsed.data.sourceId, userId)) ?? null });
    });
    app.get("/api/v1/platform/reward-state", async c => {
      const { userId } = await identityOf(c);
      if (!userId) return c.json({ error: { code: "LOGIN_REQUIRED", message: "请先登录。" } }, 401);
      const sourceId = c.req.query("sourceId");
      if (!sourceId) return c.json({ error: { code: "INVALID_INPUT", message: "请指定原件 sourceId。" } }, 400);
      return c.json({ bounty: (await bountyState(sourceId, userId)) ?? null });
    });
  }
  app.use("/api/v1/tianwang/reward-tasks/:assetId/deconstruction", bodyLimit({ maxSize: 64 * 1024 * 1024,
    onError: c => c.json({ error: { code: "INVALID_INPUT", message: "原件不能超过 64MB。" } }, 413) }));
  app.use("/api/v1/tianwang/reward-tasks/:assetId/deconstruction", executionModelRequest);
  app.post("/api/v1/tianwang/reward-tasks/:assetId/deconstruction", async c => {
    const identity = await identityOf(c);
    if (!identity.userId) return c.json({ error: { code: "LOGIN_REQUIRED", message: "请先登录。" } }, 401);
    const userId = identity.userId;
    if (!/^[1-9]\d*$/u.test(identity.userId) || !Number.isSafeInteger(Number(identity.userId)))
      return c.json({ error: { code: "BOUNTY_ACCOUNT_REQUIRED", message: "奖励任务需要使用有效的中转站账号登录。" } }, 403);
    if (!await featureAllowedForRequest(c, "deconstruct.run")) return c.json({ error: { code: "MEMBERSHIP_REQUIRED", message: "当前账号没有拆书权益。" } }, 403);
    const book = (await predefinedBountyBooks()).find(book => book.id === c.req.param("assetId"));
    if (!book || book.claimed) return c.json({ error: { code: "BOUNTY_UNAVAILABLE", message: "此书不参加活动，或首完奖励已经有人领取。" } }, 409);
    if (!runtime) return c.json({ error: { code: "UNAVAILABLE", message: "拆书服务尚未就绪，请稍后重试。" } }, 503);
    // This upload belongs to the selected platform task, not an arbitrary user-created reward entry.
    const declaredSize = Number(c.req.header("Content-Length"));
    if (declaredSize > 64 * 1024 * 1024) return c.json({ error: { code: "INVALID_INPUT", message: "原件不能超过 64MB。" } }, 413);
    const form = await c.req.formData();
    const file = form.get("file");
    if (!file || typeof file === "string" || !/\.(txt|md|markdown)$/iu.test(file.name) || !file.size || file.size > 64 * 1024 * 1024)
      return c.json({ error: { code: "INVALID_INPUT", message: "请上传 64MB 以内的全本 TXT 或 Markdown 原件。" } }, 400);
    const bytes = new Uint8Array(await file.arrayBuffer());
    const requestKey = `bounty-${book.id}-${createHash("sha256").update(identity.userId).digest("hex").slice(0, 12)}`;
    const sourceId = `${requestKey}-${createHash("sha256").update(bytes).digest("hex").slice(0, 24)}`;
    let verified = false;
    try {
      const started = await withDeconstructionRequestLock(requestKey, c.req.raw.signal, async () => {
        const prior = await queryStrict<{ source_id: string; chapter_count: number }>("SELECT source_id,chapter_count FROM predefined_book_verification WHERE asset_id=$1 AND user_id=$2 AND verified_at IS NOT NULL", [book.id, userId]);
        if (prior.length) {
          const [task] = await queryStrict<{ slug: string; deconstruction_status: string }>("SELECT slug,deconstruction_status FROM book_catalog WHERE slug=ANY($1::text[]) AND deconstructed_by=$2 AND deconstruction_status IN ('ready','in_progress') ORDER BY updated_at DESC LIMIT 1", [prior.map(row => row.source_id), userId]);
          if (task) {
            verified = true;
            await assertDeconstructionRecordActive(task.slug);
            return { slug: task.slug, title: book.title, chapterCount: prior.find(row => row.source_id === task.slug)!.chapter_count, stage: task.deconstruction_status === "ready" ? "ready" : "stored" };
          }
        }
        if (!await readSourceRow(sourceId)) await ingestTianwangSource({ sourceId, title: book.title, author: book.author,
          originalPath: "upload.txt", readOriginal: async () => bytes, writer: tianwangSourceWriter(sourceId) });
        const source = (await readSourceRow(sourceId))!;
        const chapters = ChapterMetaSchema.array().parse(JSON.parse(await readAnalysisFile(sourceId, "chapters/index.json") ?? "[]")).sort((a, b) => a.number - b.number);
        const first = chapters[0];
        if (!first?.fileName || chapters.length < 3) throw new Error("请上传完整原件，不能只上传第一章。奖励任务尚未启动。");
        const draw = await drawBookVerification(book, sourceId, source, chapters, userId);
        if (!draw.alreadyVerified) {
          const samples = await Promise.all(draw.sampleNumbers.map(async number => {
            const chapter = chapters.find(chapter => chapter.number === number);
            const content = chapter?.fileName ? await readAnalysisFile(sourceId, `chapters/${chapter.fileName}`) : null;
            if (!content || !chapter) throw new Error(`原件第 ${number} 章读取失败，请重新上传。`);
            return { number, title: chapter.title, content };
          }));
          await submitBookVerification(book, sourceId, source, samples, userId);
        }
        verified = true;
        const [existing] = await queryStrict<{ deconstruction_status: string }>("SELECT deconstruction_status FROM book_catalog WHERE slug=$1 AND deconstructed_by=$2", [sourceId, userId]);
        if (existing && ["ready", "in_progress"].includes(existing.deconstruction_status))
          return { slug: sourceId, title: book.title, chapterCount: source.chapterCount, stage: existing.deconstruction_status === "ready" ? "ready" : "stored" };
        return runtime.startSourceDeconstruction({ sourceId, workflowId: `deconstruct-${randomUUID()}`, license: "licensed",
          version: "1.0.0", genres: [], stages: ["worldview", "outline", "character", "chapter_plan", "chapter_write"] });
      });
      return c.json({ deconstruction: started }, 202);
    } catch (cause) {
      return c.json({ error: { code: verified ? "DECONSTRUCTION_START_FAILED" : "BOUNTY_VERIFICATION_FAILED", message: cause instanceof Error ? cause.message : verified ? "拆书启动失败，请重试。" : "原件核对失败，请重试。" } }, verified ? 503 : 422);
    }
  });
  app.post("/api/v1/deconstructions/:slug/reward", async c => {
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: { code: "LOGIN_REQUIRED", message: "请先登录。" } }, 401);
    const slug = c.req.param("slug");
    try {
      if (!await bountyState(slug, userId)) return c.json({ error: { code: "BOUNTY_UNAVAILABLE", message: "此书没有预制任务奖励资格。" } }, 404);
      return c.json({ bounty: await claimPredefinedBounty(slug, userId) });
    } catch (cause) {
      if (cause instanceof CloudLedgerUnavailable) return c.json({ error: { code: "CLOUD_UNAVAILABLE", message: cause.message } }, 502);
      return c.json({ error: { code: "NOT_READY", message: cause instanceof Error ? cause.message : "尚未满足领奖条件。" } }, 409);
    }
  });
}
