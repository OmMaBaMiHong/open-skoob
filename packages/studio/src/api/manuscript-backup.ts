/**
 * 书稿备份 —— 把 `books/<id>/` 收进对象存储。
 *
 * 触发点是章节完成：那是书稿真正增长的时刻，也是最该有还原点的时刻。
 * 内容没变会自动跳过（见 snapshotManuscript），所以频繁触发不会刷屏。
 *
 * **备份失败绝不能影响写作**——所有调用都吞掉异常，写书永远优先。
 */
import { getBookPersistence } from "@skoob/core";
import { snapshotManuscript, isSourceStoreEnabled, type ManuscriptFile } from "@skoob/core/db";

/** 只备份用户产出，不备份可重建的中间物。 */
const SKIP_DIRS = new Set(["tianyan", "snapshots", "state"]);
const KEEP_EXT = new Set([".md", ".json", ".txt"]);
/** 单文件上限：正文不该有这么大，超了多半是误放的二进制。 */
const MAX_FILE_BYTES = 2 * 1024 * 1024;

/**
 * 从真相源（对象存储）收集书稿文件。以前读服务器本地盘——本地那份是只拉不更新的缓存，
 * 备份到的可能是修订之前的旧版本（2026-09-24）。
 */
async function collect(bookId: string, out: ManuscriptFile[]): Promise<void> {
  const persistence = getBookPersistence();
  for (const path of await persistence.listFiles(bookId).catch(() => [])) {
    const segments = path.split("/");
    if (segments.slice(0, -1).some((segment) => SKIP_DIRS.has(segment))) continue;
    const name = segments[segments.length - 1] ?? "";
    const ext = name.includes(".") ? name.slice(name.lastIndexOf(".")) : "";
    if (!KEEP_EXT.has(ext)) continue;
    const content = await persistence.readFile(bookId, path).catch(() => null);
    if (content === null || Buffer.byteLength(content, "utf-8") > MAX_FILE_BYTES) continue;
    out.push({ path, content });
  }
}

export interface BackupResult {
  readonly ok: boolean;
  readonly files: number;
  readonly skipped: boolean;
  readonly reason?: string;
}

/**
 * 备份一本书。
 *
 * 跳过 `story/tianyan/`（仿真产物，可重跑）与 `snapshots/`（本地历史），
 * 只收正文、大纲、世界观、角色卡这些**写出来就没法重建**的东西。
 */
export async function backupManuscript(
  projectRoot: string,
  bookId: string,
): Promise<BackupResult> {
  if (!isSourceStoreEnabled()) {
    return { ok: false, files: 0, skipped: true, reason: "对象存储未配置" };
  }
  void projectRoot;
  const files: ManuscriptFile[] = [];
  await collect(bookId, files);
  if (files.length === 0) {
    return { ok: false, files: 0, skipped: true, reason: "没有可备份的内容" };
  }
  try {
    const snap = await snapshotManuscript({ bookId, files });
    if (!snap) return { ok: true, files: files.length, skipped: true, reason: "内容未变化" };
    console.log(`[manuscript] 备份《${bookId}》：${snap.files} 个文件 / ${Math.round(snap.bytes / 1024)}KB`);
    return { ok: true, files: snap.files, skipped: false };
  } catch (error) {
    // 备份失败只告警——写书永远优先。
    console.warn(`[manuscript] 备份跳过：${error instanceof Error ? error.message : String(error)}`);
    return { ok: false, files: 0, skipped: true, reason: "备份失败" };
  }
}
