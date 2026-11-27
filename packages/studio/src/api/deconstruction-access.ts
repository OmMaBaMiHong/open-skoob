import type { MiddlewareHandler } from "hono";
import { queryStrict } from "@skoob/core/db";
import { identityOf } from "./auth-context.js";
import { ApiError } from "./errors.js";

/** Correlated with book_catalog bc; $1 is the verified current user. */
export const DECONSTRUCTION_OWNER_SQL = `CASE
  WHEN EXISTS (SELECT 1 FROM book b WHERE b.slug=bc.slug)
    THEN EXISTS (SELECT 1 FROM book b WHERE b.slug=bc.slug AND b.owner_user_id=$1)
  WHEN EXISTS (SELECT 1 FROM tianwang_source s WHERE s.source_id=bc.slug)
    THEN EXISTS (SELECT 1 FROM tianwang_source s WHERE s.source_id=bc.slug AND s.owner_user_id=$1)
  ELSE EXISTS (SELECT 1 FROM asset a WHERE a.type='book'
    AND (a.slug=bc.slug OR a.graph_id=bc.slug OR a.id::text=bc.slug) AND a.creator_user_id=$1)
END`;

export async function readDeconstructionControl(ownerId: string | null, slug: string): Promise<{ owned: boolean; templateOnly: boolean }> {
  const rows = ownerId ? await queryStrict<{ owned: boolean; template_only: boolean }>(
    `SELECT (${DECONSTRUCTION_OWNER_SQL}) AS owned,bc.template_only FROM book_catalog bc WHERE bc.slug=$2`, [ownerId, slug]) : [];
  return { owned: rows[0]?.owned === true, templateOnly: rows[0]?.template_only === true };
}

export async function assertDeconstructionPublicationEditable(slug: string): Promise<void> {
  const [row] = await queryStrict(`SELECT id FROM work_publication_reward WHERE kind='deconstruction'
    AND publication_id=(SELECT asset_id FROM book_catalog WHERE slug=$1)`, [slug]);
  if (row) throw new ApiError(409, "PUBLICATION_LOCKED", "已公开的完结成果已锁定，可上传原文创建新的拆书任务。");
}

/** The original HTTP gate and shared interaction controls use the same mutation authority. */
export async function assertDeconstructionMutation(ownerId: string | null, slug: string, publication = false, changesResult = true): Promise<void> {
  const access = await readDeconstructionControl(ownerId, slug);
  if (!access.owned) throw new ApiError(404,"RESOURCE_NOT_FOUND","资源不存在或无权访问。");
  if (access.templateOnly && !publication) throw new ApiError(409,"TEMPLATE_ONLY","这是上传的模板成果，不含原书和拆书任务，不能续跑或重置。");
  const [lifecycle] = await queryStrict<{ deleted_at: Date | null; purge_state: string | null }>(
    "SELECT deleted_at,purge_state FROM deconstruction_record_lifecycle WHERE slug=$1", [slug]);
  if (lifecycle?.deleted_at || lifecycle?.purge_state) throw new ApiError(409,"RECORD_DELETED","记录已删除，请先在已删除列表恢复；永久删除中的记录不能继续执行。");
  if (!publication && changesResult) await assertDeconstructionPublicationEditable(slug);
}

/** Public preview permission never grants control of the underlying task. */
export const deconstructionMutationGate: MiddlewareHandler = async (c, next) => {
  if (["GET", "HEAD", "OPTIONS"].includes(c.req.method)) return next();
  const { userId } = await identityOf(c);
  const action = c.req.path.split("/").at(-1) ?? "";
  try { await assertDeconstructionMutation(userId,c.req.param("slug")!,action === "publication", ["reset", "resume", "realm-ladder", "repair-chapters"].includes(action)); }
  catch(error) {
    if(error instanceof ApiError) return c.json({ error:{code:error.code,message:error.message} },error.status as 404|409);
    throw error;
  }
  return next();
};
