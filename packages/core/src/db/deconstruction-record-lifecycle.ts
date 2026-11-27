import { queryStrict } from "./pool.js";

export interface DeconstructionRecordLifecycle {
  readonly deletedAt: string | null;
  readonly purgeState: "deleting" | "done" | null;
}

export async function readDeconstructionRecordLifecycle(slug: string): Promise<DeconstructionRecordLifecycle | null> {
  const [row] = await queryStrict<{ deleted_at: Date | string | null; purge_state: "deleting" | "done" | null }>(
    "SELECT deleted_at, purge_state FROM deconstruction_record_lifecycle WHERE slug = $1", [slug],
  );
  return row ? {
    deletedAt: row.deleted_at instanceof Date ? row.deleted_at.toISOString() : row.deleted_at,
    purgeState: row.purge_state,
  } : null;
}

export async function assertDeconstructionRecordActive(slug: string): Promise<void> {
  const lifecycle = await readDeconstructionRecordLifecycle(slug);
  if (lifecycle?.purgeState) throw new Error("该拆书记录已永久删除或正在永久删除，请上传原文新建拆书任务。");
  if (lifecycle?.deletedAt) throw new Error("该拆书记录已删除，请先在已删除列表恢复，或上传新文件新建任务。");
}
