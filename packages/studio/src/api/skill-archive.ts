/**
 * 技能/模板归档 —— 把库里的技能内容收进对象存储。
 *
 * 只归档**产出型**技能，不归档内置件：
 *   - `novel-source-*`  拆书产物（天王模板）。几小时的活儿，300KB 的
 *                       novel-skill.json，此前只在本地磁盘。
 *   - 其余带 `.` 的自定义 id（用户自建）。
 *   - `genre-*` / `creation-*` / `deslop-*` 这些内置件不归档：它们的源在
 *     仓库里（packages/core/genres 与 skills），重装就有，存一遍是白花钱。
 *
 * **归档失败绝不能影响发布**——调用方一律吞掉异常。
 */
import {
  archiveSkill, readCapabilityFilesBySlug, isSourceStoreEnabled, type SkillFile,
} from "@skoob/core/db";

/** 内置技能的 id 前缀：源在仓库里，可重建，不归档。 */
const BUILTIN_PREFIXES = ["genre-", "creation-", "deslop-", "chapter-", "novel-template"];

/** 单文件上限：模板是 JSON/Markdown，超了多半是误放的东西。 */
const MAX_FILE_BYTES = 8 * 1024 * 1024;

export function isArchivableSkill(skillId: string): boolean {
  if (skillId.startsWith("novel-source-")) return true;
  return !BUILTIN_PREFIXES.some((p) => skillId.startsWith(p));
}

export interface SkillArchiveOutcome {
  readonly ok: boolean;
  readonly uploaded: number;
  readonly skipped: boolean;
  readonly reason?: string;
}

/**
 * 归档一个技能。
 *
 * 内容从库里取（asset_content），不是从磁盘目录——技能早就不落盘了，
 * 按目录找只会永远得到「技能目录不存在」，而这个失败是被吞掉的，
 * 于是归档静默地一份都不做。
 *
 * 已在存储里且内容相同的文件跳过；内容变了（迁移、重发布）就覆盖。
 * 查询一律读库（唯一真相源），归档只作备份。
 */
export async function backupSkill(
  _projectRoot: string,
  skillId: string,
): Promise<SkillArchiveOutcome> {
  if (!isSourceStoreEnabled()) {
    return { ok: false, uploaded: 0, skipped: true, reason: "对象存储未配置" };
  }
  if (!isArchivableSkill(skillId)) {
    return { ok: false, uploaded: 0, skipped: true, reason: "内置技能，源在仓库里" };
  }

  const stored = await readCapabilityFilesBySlug(skillId).catch(() => []);
  const files: SkillFile[] = stored
    .filter((f) => Buffer.byteLength(f.content, "utf-8") <= MAX_FILE_BYTES)
    .map((f) => ({ path: f.path, content: f.content }));
  if (files.length === 0) {
    return { ok: false, uploaded: 0, skipped: true, reason: "库里没有这个技能的内容" };
  }

  const res = await archiveSkill({ skillId, files });
  if (!res) return { ok: false, uploaded: 0, skipped: true, reason: "对象存储未配置" };
  if (res.uploaded > 0) {
    console.log(`[skill] 已归档 ${skillId}：${res.uploaded} 个文件 / ${(res.bytes / 1024).toFixed(0)}KB（跳过 ${res.skipped} 个已存在）`);
  }
  return { ok: true, uploaded: res.uploaded, skipped: false };
}

