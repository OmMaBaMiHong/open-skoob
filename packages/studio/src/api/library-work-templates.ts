import { join } from "node:path";
import { Hono } from "hono";
import { readFile } from "@skoob/core";
import { getShortStory, listChapters, queryStrict, readBook, readBookFileBytes, requirePool } from "@skoob/core/db";
import { identityOf } from "./auth-context.js";
import { ApiError } from "./errors.js";
import { mayEarnWorkPublicationReward, readWorkPublicationReward, reserveWorkPublicationReward, settleWorkPublicationReward, WORK_PUBLICATION_REWARD_YUAN } from "./work-publication-reward.js";

type TextKind = "long" | "short";
type Section = { title: string; body: string };
type Snapshot = { title: string; description: string; sections: Section[]; finished: boolean };

function numericId(id: string) {
  return /^[1-9]\d{0,18}$/u.test(id) && BigInt(id) <= 9223372036854775807n;
}

const notFound = () => new ApiError(404, "RESOURCE_NOT_FOUND", "作品不存在或无权公开。");

/** Publish only the saved manuscript, never the author's workspace, attachments or AI conversation. */
async function readSnapshot(root: string, kind: TextKind, workId: string, owner: string): Promise<Snapshot> {
  if (kind === "long") {
    const book = await readBook(workId);
    if (!book || book.ownerUserId !== owner) throw notFound();
    const sections: Section[] = [];
    for (const chapter of await listChapters(workId)) {
      if (!chapter.objectPath) continue;
      const content = await readBookFileBytes(workId, chapter.objectPath);
      if (!content) throw new ApiError(409, "MANUSCRIPT_UNAVAILABLE", `第 ${chapter.number} 章正文暂不可读取，请重试。`);
      sections.push({ title: `第 ${chapter.number} 章 ${chapter.title}`, body: Buffer.from(content).toString("utf8") });
    }
    return { title: book.title, description: "", sections, finished: book.status === "completed" };
  }
  if (!numericId(workId)) throw notFound();
  if (kind === "short") {
    const short = await getShortStory({ id: Number(workId) });
    if (short?.ownerUserId !== owner) throw notFound();
    const draft = short.status === "succeeded" ? await readFile(join(root, "shorts", short.storyId, "final", "short-story.json"), "utf8") : null;
    const chapters = draft ? (JSON.parse(draft) as { chapters?: { number: number; title: string; content: string }[] }).chapters : [];
    return { title: short.title || "未命名短篇", description: short.synopsis, finished: short.status === "succeeded", sections: (chapters ?? []).map(chapter => ({
      title: `第 ${chapter.number} 章 ${chapter.title}`, body: chapter.content,
    })) };
  }
  throw notFound();
}
async function findPublishedTextWork(kind: TextKind, workId: string, owner: string) {
  const [row] = await queryStrict<{ id: string; locked: boolean }>(`SELECT id::text,locked_at IS NOT NULL AS locked
    FROM library_work_template WHERE kind=$1 AND work_id=$2 AND owner_user_id=$3`, [kind, workId, owner]);
  return row;
}

async function readTextWorkPublication(kind: TextKind, workId: string, owner: string) {
  const published = await findPublishedTextWork(kind, workId, owner);
  if (published?.locked) return { templateId: published.id, locked: true,
    reward: await readWorkPublicationReward(kind, published.id, owner) };
  if (!mayEarnWorkPublicationReward(owner)) return { locked: false };
  let finished: boolean;
  if (kind === "long") {
    const book = await readBook(workId);
    if (book?.ownerUserId !== owner) throw notFound();
    finished = book.status === "completed";
  } else {
    if (!numericId(workId)) throw notFound();
    const work = await getShortStory({ id: Number(workId) });
    if (work?.ownerUserId !== owner) throw notFound();
    finished = work.status === "succeeded";
  }
  return { locked: false, reward: finished ? { status: "eligible", amountYuan: WORK_PUBLICATION_REWARD_YUAN } : undefined };
}

export async function publishLibraryTextWork(root: string, kind: TextKind, workId: string, owner: string) {
  const published = await findPublishedTextWork(kind, workId, owner);
  if (published?.locked) return { templateId: published.id, reward: await settleWorkPublicationReward(kind, published.id, owner) };
  const snapshot = await readSnapshot(root, kind, workId, owner);
  if (!snapshot.sections.length) throw new ApiError(409, "MANUSCRIPT_UNAVAILABLE", "作品还没有可公开的正文。请先保存正文，再公开为模板。");
  const db = await requirePool().connect();
  let templateId: string;
  try {
    await db.query("BEGIN");
    const { rows: [template] } = await db.query<{ id: string }>(`INSERT INTO library_work_template(kind,work_id,owner_user_id,title,description,sections,locked_at)
      VALUES($1,$2,$3,$4,$5,$6::jsonb,CASE WHEN $7 THEN now() END)
      ON CONFLICT(kind,work_id,owner_user_id) DO UPDATE SET title=EXCLUDED.title,description=EXCLUDED.description,
        sections=EXCLUDED.sections,published_at=now(),locked_at=EXCLUDED.locked_at
      WHERE library_work_template.locked_at IS NULL RETURNING id::text`,
    [kind, workId, owner, snapshot.title, snapshot.description, JSON.stringify(snapshot.sections), snapshot.finished]);
    if (template && snapshot.finished && mayEarnWorkPublicationReward(owner)) await reserveWorkPublicationReward(db, kind, template.id, owner);
    templateId = template?.id ?? (await db.query<{ id: string }>(`SELECT id::text FROM library_work_template
      WHERE kind=$1 AND work_id=$2 AND owner_user_id=$3`, [kind, workId, owner])).rows[0]!.id;
    await db.query("COMMIT");
  } catch (cause) { await db.query("ROLLBACK"); throw cause; }
  finally { db.release(); }
  return { templateId, reward: await settleWorkPublicationReward(kind, templateId, owner) };
}

export function libraryWorkTemplateRoutes(root: string) {
  const app = new Hono();
  app.get("/api/v1/library/works/:kind/:id/publication", async c => {
    const { userId } = await identityOf(c);
    if (!userId) throw new ApiError(401, "LOGIN_REQUIRED", "请先登录。");
    const { kind, id } = c.req.param();
    if (kind !== "long" && kind !== "short") throw notFound();
    c.header("Cache-Control", "private, no-store");
    return c.json(await readTextWorkPublication(kind, id, userId));
  });
  app.post("/api/v1/library/works/:kind/:id/template", async c => {
    const { userId } = await identityOf(c);
    if (!userId) throw new ApiError(401, "LOGIN_REQUIRED", "请先登录。");
    const { kind, id } = c.req.param();
    if (kind !== "short") throw notFound();
    const publication = await publishLibraryTextWork(root, kind, id, userId);
    return c.json({ ...publication, message: "作品已公开为模板。" });
  });
  app.get("/api/v1/library/work-templates", async c => {
    const cursor = c.req.query("cursor");
    if (cursor && !numericId(cursor)) throw notFound();
    const items = await queryStrict<{ id: string; kind: TextKind; title: string; description: string }>(
      `SELECT id::text,kind,title,description FROM library_work_template WHERE ($1::bigint IS NULL OR id<$1)
        AND ($2='' OR strpos(lower(title),lower($2))>0) ORDER BY library_work_template.id DESC LIMIT 21`, [cursor ?? null, c.req.query("q")?.trim() ?? ""]);
    return c.json({ templates: items.slice(0, 20), nextCursor: items.length > 20 ? items[19]!.id : null });
  });
  app.get("/api/v1/library/work-templates/:id", async c => {
    const id = c.req.param("id");
    if (!numericId(id)) throw notFound();
    const [template] = await queryStrict<{ id: string; kind: TextKind; title: string; description: string; sections: Section[] }>(
      "SELECT id::text,kind,title,description,sections FROM library_work_template WHERE id=$1", [id]);
    if (!template) throw notFound();
    return c.json(template);
  });
  return app;
}
