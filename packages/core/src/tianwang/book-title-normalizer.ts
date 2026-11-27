import OpenCC from "opencc-js";

/**
 * 书名归一适配器（书本入库链路的最上层规范化动作，章节适配器的上一层）。
 *
 * 同一本书的书名在野外观测到的形态：《恐怖复苏》《恐怖复苏修订版》
 * 《恐怖复苏（惊叫版）》《恐怖復甦》（台版繁体）《恐怖复苏：完整版》。
 * 判定「是不是同一本书」一律用这里的规范键，不用原始书名。
 *
 * 产出的键不要求"好看"，只要求**同一本书稳定得到同一个键**。
 */

const t2s = OpenCC.Converter({ from: "t", to: "cn" });

/** 版本注记词：出现（通常在尾部）即剥掉，直到不再变化。 */
const EDITION_SUFFIX =
  /(修订版|修订|精校版|精校|校对版|校对|惊叫版|惊叫|典藏版|典藏|珍藏版|珍藏|纪念版|完整版|完结版|全本|全集|无删减版|无删减|删减版|大字版|插图版|插图本|新版|旧版|繁体版|繁體版|繁体|繁體|台版|简体版|简体|正编|终版|final|complete)/gi;

function fullToHalf(value: string): string {
  return value
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, " ");
}

export function normalizeBookTitle(title: string): string {
  let value = fullToHalf(String(title ?? "")).trim();
  if (!value) return "";
  // 繁→简（台版/港版书名的最大差异源）。
  value = t2s(value);
  // 括号段整体去掉（【】（）()[]〔〕《》〈〉里的内容几乎都是版本/站点注记）。
  value = value.replace(/[【〔（(]\s*[^】〕）)]*\s*[】〕）)]/g, "");
  // 取主标题：副标题分隔符（：／:／—／－－／|）只留第一段。
  value = value.split(/[:：｜\|—－]/)[0] ?? value;
  // 只保留「汉字/字母/数字」，其余标点空白全部剥掉。
  value = value.replace(/[^\p{Script=Han}a-z0-9]/giu, "");
  // 循环剥版本后缀（剥完一轮可能又露出新的，如「XX精校修订版」）。
  for (let i = 0; i < 5; i++) {
    const next = value.replace(EDITION_SUFFIX, "");
    if (next === value) break;
    value = next;
  }
  const key = value.trim().toLowerCase();
  // 全部被剥空（比如书名就叫「精校版」）→ 退回去括号后的原文，保证键非空。
  return key || value.trim() || String(title ?? "").trim();
}

/** 两个书名是否归一为同一本。 */
export function sameBookTitle(a: string, b: string): boolean {
  const ka = normalizeBookTitle(a);
  const kb = normalizeBookTitle(b);
  return ka.length > 0 && ka === kb;
}

/** 作者归一：占位作者（上传材料作者/未知/佚名…）不参与「同名不同人」判定。 */
export function normalizeAuthor(author: string | null | undefined): string {
  const value = fullToHalf(String(author ?? "")).trim().toLowerCase();
  if (!value || /^(上传材料作者|未知|佚名|不详|anonymous|unknown)$/.test(value)) return "";
  return value;
}

/** 作者是否冲突：两边都有真实且不同的作者才算冲突（占位不算）。 */
export function authorsConflict(a: string | null | undefined, b: string | null | undefined): boolean {
  const na = normalizeAuthor(a);
  const nb = normalizeAuthor(b);
  return na.length > 0 && nb.length > 0 && na !== nb;
}
