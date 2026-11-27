/**
 * 章节文件名 —— 全仓唯一的规则。
 *
 * 以前有四份各写各的：拆书入库（去非法字符、空白与连续的点换 `-`、限 200 字节）、
 * 拆书运行时按标题重拼（不处理点、限 96 字符）、写书两处（非法字符换 `_`）。
 * 入库和读取对不上，标题带省略号（「不借，滚....」）的章就读不到，
 * 再撞上「路径包含 ..」的粗检查，整本书启动失败。
 *
 * 规则：
 *   - 文件名 = 4 位章号 + `_` + 清洗后的标题 + `.md`；
 *   - 标题里的路径分隔符与 Windows 非法字符、空白、连续的点都换成 `-`，结尾的点去掉；
 *   - 按 UTF-8 限 200 字节，给章号和扩展名留余量；清洗完为空就用 `chapter`。
 *
 * 文件名只在**写入时**算一次，并记进章节索引（`fileName`）；读取方用记下来的名字，
 * 不按标题重拼——规则将来再改，老书照样读得到。
 */

export function chapterTitleSlug(title: string): string {
  const clean = title.replace(/[\\/:*?"<>|]/gu, "-").replace(/\s+/gu, "-").replace(/\.{2,}/gu, "-");
  let compact = "";
  let bytes = 0;
  for (const char of clean) {
    bytes += Buffer.byteLength(char, "utf-8");
    if (bytes > 200) break;
    compact += char;
  }
  // 与已入库的老书保持同一结果（不去首尾空白）；只有清洗后一个实字都不剩时才用 `chapter`。
  const slug = compact.replace(/\.+$/u, "");
  return /[^-]/u.test(slug) ? slug : "chapter";
}

/** `0170_第170章-不借，滚-.md` */
export function chapterFileName(number: number, title: string): string {
  return `${String(number).padStart(4, "0")}_${chapterTitleSlug(title)}.md`;
}

/** `chapters/0170_第170章-不借，滚-.md` */
export function chapterFilePath(number: number, title: string): string {
  return `chapters/${chapterFileName(number, title)}`;
}

/**
 * 相对路径防穿越 —— 对象存储 / 书内文件读写前的统一检查。
 *
 * 只拒绝会跳出目录的写法：绝对路径、反斜杠、以及**整段**是 `.` / `..` 或空段的路径。
 * 「包含两个点」不算：章节标题、技能文件名里带省略号是正常内容。
 */
export function isSafeRelativePath(relPath: string): boolean {
  if (!relPath || relPath.startsWith("/") || relPath.includes("\\") || relPath.includes("\0")) return false;
  return relPath.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

export function assertSafeRelativePath(relPath: string, label = "路径"): void {
  if (!isSafeRelativePath(relPath)) throw new Error(`${label}不安全: ${relPath}`);
}
