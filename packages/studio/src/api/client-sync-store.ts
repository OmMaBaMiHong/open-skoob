/**
 * 客户端云端同步——唯一接口（老板 2026-10-06：一个接口的事，不新造存储）。
 *
 * 客户端（本地模式）打开开关后，创作循环每步事件经 client-sync-uplink 打到这里；
 * 接口内部把数据**串进网页端既有的存储链路**，零新表：
 * - 书       → book 表（saveBook UPSERT，网页端书库天然显示）
 * - 章节正文 → 对象存储（getBookPersistence().putFile，同网页端章节落盘）+ book_chapter 指针（upsertChapter）
 * - 非章步骤（世界观/大纲/卷纲…）→ book.config.clientSync.lastStep（既有 config jsonb 列）
 * 开关与上行凭据也在既有 user_preference（client_sync 域），无新表。
 */
import { Hono } from "hono";
import { getBookPersistence } from "@skoob/core";
import { requirePool, upsertChapter, readPreference, mergePreference, readBook, readBookExecutionTransfer, withBookTransferImport } from "@skoob/core/db";
import { z } from "zod";
import { createHash } from "node:crypto";
import { identityOf } from "./auth-context.js";

const SyncPayloadSchema=z.object({
  localBookId:z.string().min(1).max(200).refine(s=>!/[\\/\0]/u.test(s)&&s!=="."&&s!==".."),
  cloudBookId:z.string().optional(),transferId:z.string().uuid().optional(),version:z.number().int().nonnegative().optional(),
  bookTitle:z.string(),stepType:z.string().optional(),stepStatus:z.string().optional(),stepSummary:z.string().optional(),
  chapters:z.array(z.object({chapterNo:z.number().int().positive(),title:z.string(),content:z.string(),words:z.number().nonnegative()})).optional(),
});

export function clientSyncRoutes() {
  const app = new Hono();
  const pool = requirePool();

  /** 云端同步开关（客户端设置页读写；默认关——不打开就纯本地跑）。 */
  app.get("/api/v1/client-sync/config", async (c) => {
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: "LOGIN_REQUIRED", message: "请先登录。" }, 401);
    const pref = await readPreference<{ cloudEnabled?: boolean }>(userId, "client_sync") as { cloudEnabled?: boolean };
    return c.json({ cloudEnabled: pref.cloudEnabled === true });
  });

  app.put("/api/v1/client-sync/config", async (c) => {
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: "LOGIN_REQUIRED", message: "请先登录。" }, 401);
    const body = (await c.req.json<{ cloudEnabled?: boolean }>().catch(() => ({}))) as { cloudEnabled?: boolean };
    const cloudEnabled = body.cloudEnabled === true;
    await mergePreference(userId, "client_sync", { cloudEnabled });
    return c.json({ code: 0, cloudEnabled });
  });

  /** 唯一上传接口：客户端每个步骤完成打一次，接口内部串进既有存储。 */
  app.post("/api/v1/client-sync/progress", async (c) => {
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: "LOGIN_REQUIRED", message: "请先登录。" }, 401);
    const parsed=SyncPayloadSchema.safeParse(await c.req.json().catch(()=>null));
    if(!parsed.success)return c.json({error:"INVALID_BODY",message:"同步内容格式不正确。"},400);
    const body=parsed.data;
    const db=await pool.connect();
    const syncLock=`client-sync:${userId}:${body.cloudBookId ?? body.localBookId}`;
    try {
    await db.query("SELECT pg_advisory_lock(hashtext($1))",[syncLock]);
    let targetId=body.cloudBookId ?? body.localBookId;
    let book=await readBook(targetId);
    if(body.cloudBookId) {
      const transfer=await readBookExecutionTransfer(targetId);
      if(!book || book.ownerUserId!==userId || transfer?.direction!=="outgoing" || transfer.id!==body.transferId || transfer.status!=="away" || (transfer.expiresAt ?? 0)<=Date.now() || transfer.syncPending)return c.json({error:"TRANSFER_MISMATCH",message:"作品执行归属已变化，请重新打开作品。"},409);
    } else {
      const prior=(await pool.query<{slug:string}>("SELECT slug FROM book WHERE owner_user_id=$1 AND config->'clientSync'->>'localBookId'=$2",[userId,body.localBookId])).rows[0];
      if(prior)targetId=prior.slug;
      else if(book)targetId=`${body.localBookId.slice(0,170)}-local-${createHash("sha256").update(`${userId}:${body.localBookId}`).digest("hex").slice(0,8)}`;
      book=await readBook(targetId);
      if(book && (book.ownerUserId!==userId || (book.config.clientSync as {localBookId?:string}|undefined)?.localBookId!==body.localBookId))return c.json({error:"SYNC_ID_CONFLICT",message:"云端已有不同的同名作品，本次未覆盖。"},409);
    }
    if(!body.cloudBookId && await readBookExecutionTransfer(targetId))return c.json({error:"TRANSFER_MISMATCH",message:"请从接手的客户端同步这本书。"},409);
    if(!book) {
      if((await pool.query("SELECT id FROM book_deletion WHERE slug=$1",[targetId])).rowCount)return c.json({error:"SYNC_ID_CONFLICT",message:"原作品已删除，本次未重新创建。"},409);
      const config={id:targetId,title:body.bookTitle.slice(0,200),creationMode:"guided",clientSync:{localBookId:body.localBookId}};
      await pool.query("INSERT INTO book(slug,title,config,owner_user_id) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING",[targetId,config.title,config,userId]);
      book=await readBook(targetId);
      if(!book || book.ownerUserId!==userId || (book.config.clientSync as {localBookId?:string}|undefined)?.localBookId!==body.localBookId)return c.json({error:"SYNC_ID_CONFLICT",message:"云端已有不同的同名作品，本次未覆盖。"},409);
    }
    const previous=book?.config.clientSync as {version?:number} | undefined;
    if(body.version!==undefined && (previous?.version??-1)>body.version)return c.json({code:0,stored:0,bookId:targetId});
    const stored = await withBookTransferImport(targetId,async()=>{
    // ② 章节：正文进既有对象存储（与网页端章节同一落盘），指针进既有 book_chapter。
    let count = 0;
    for (const chapter of body.chapters ?? []) {
      if (!Number.isInteger(chapter.chapterNo) || chapter.chapterNo <= 0 || typeof chapter.content !== "string" || !chapter.content.trim()) continue;
      const priorChapter=(await pool.query<{object_path:string;meta:Record<string,unknown>}>("SELECT object_path,meta FROM book_chapter WHERE book_id=$1 AND number=$2",[targetId,chapter.chapterNo])).rows[0];
      const objectPath = priorChapter?.object_path || `chapters/${String(chapter.chapterNo).padStart(4, "0")}.md`;
      await getBookPersistence().putFile(targetId, objectPath, chapter.content);
      await upsertChapter(targetId, {
        number: chapter.chapterNo,
        title: String(chapter.title ?? `第${chapter.chapterNo}章`).slice(0, 200),
        status: "approved",
        wordCount: chapter.words || chapter.content.length,
        objectPath,
        contentSha256: createHash("sha256").update(chapter.content).digest("hex"),
        meta: { ...priorChapter?.meta, syncedFromClient: true },
      });
      count += 1;
    }

    const progress={localBookId:body.localBookId,version:body.version??previous?.version,lastStepType:body.stepType??"",lastStepStatus:body.stepStatus??"",lastStepSummary:String(body.stepSummary??"").slice(0,300),syncedAt:new Date().toISOString()};
    await pool.query("UPDATE book SET config=jsonb_set(config,'{clientSync}',coalesce(config->'clientSync','{}'::jsonb) || $2::jsonb),updated_at=now() WHERE slug=$1",[targetId,JSON.stringify(progress)]);

    return count;
    });
    return c.json({ code: 0, stored,bookId:targetId });
    } finally {
      try { await db.query("SELECT pg_advisory_unlock(hashtext($1))",[syncLock]); } finally { db.release(); }
    }
  });

  return app;
}
