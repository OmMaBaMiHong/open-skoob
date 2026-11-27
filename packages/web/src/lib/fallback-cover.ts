/**
 * 全站唯一的封面静态兜底引擎 —— 天王级无字底图 + 可替换书名层。
 *
 * 2026-09-29 老板拍板二代升级：一代的 SVG 六画意换成「天王模板去字底图池」
 * （16 张底图由 AI 图生图从天王原版去字而来，一次性成本，前端零成本复用）；
 * 书名/作者不再烧进图里，由 BookCover 组件以海报式排版叠印（底部渐变暗场 +
 * 宋体金字书名 + 作者行），同一张底图配任何书名。
 *
 * 确定性：底图 = 题材关键词优先（genre + 书名联合匹配），未命中按哈希；
 * 同一本书永远同一张。
 *
 * 两类出口：
 * - fallbackCoverArt(title, {genre}) → 无字底图资产地址。页面自己叠书名的场合
 *   （脑洞牌/扫榜/分享落地页/小芯片/图谱纹理）直接用它。
 * - layoutFallbackTitle(title) → 书名换行。BookCover 的海报式叠字层用。
 *
 * 底图来源留档：design/candidate-styles/（2026-09-29 拍板去字方案）。
 */

/* ── 确定性伪随机：种子 = 书名哈希 ── */
function hashTitle(title: string): number {
  let h = 2166136261;
  for (const ch of title) {
    h ^= ch.codePointAt(0) ?? 0;
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

/* ── 底图池：assets/fallback-covers/*.webp（540×720，3:4）── */
const plateUrls = import.meta.glob("../assets/fallback-covers/*.webp", {
  eager: true, query: "?url", import: "default",
}) as Record<string, string>;

const PLATE_SRC = new Map(
  Object.entries(plateUrls).map(([path, url]) => {
    const key = path.split("/").pop()!.replace(/\.webp$/u, "");
    return [key, url] as const;
  }),
);

/* 题材关键词 → 底图候选（同题材内按哈希再分），无命中全池随机 */
const GENRE_PLATES: ReadonlyArray<{ test: readonly string[]; picks: readonly string[] }> = [
  { test: ["诡", "怖", "惊", "谜", "悬", "煞", "魇", "禁", "尸", "鬼", "怨", "噬", "墓", "邪"], picks: ["110", "231"] },
  { test: ["魔", "妖", "神", "血", "狂", "战", "燃", "武"], picks: ["99", "114"] },
  { test: ["仙", "剑", "道", "宗", "灵", "修", "苟"], picks: ["130", "139"] },
  { test: ["情", "爱", "恋", "婚", "妻", "聘", "心动", "宠", "美食", "食", "厨"], picks: ["243", "252"] },
  { test: ["都", "市", "系统", "重生", "直播", "神豪", "异能"], picks: ["98", "238"] },
  { test: ["星", "宇", "银河", "星际", "机", "舰", "末世", "科幻"], picks: ["107"] },
  { test: ["历史", "架空", "庙堂", "权谋", "官", "王", "侯", "宋", "明", "汉", "唐", "三国", "雪", "刀"], picks: ["126", "129"] },
  { test: ["天", "寿", "灯", "龙", "兽", "荒", "完美"], picks: ["111", "112"] },
];

function pickPlateKey(seedText: string): string {
  const keys = [...PLATE_SRC.keys()];
  if (!keys.length) return "";
  for (const family of GENRE_PLATES) {
    if (family.test.some((keyword) => seedText.includes(keyword))) {
      const key = family.picks[hashTitle(seedText) % family.picks.length];
      return PLATE_SRC.has(key) ? key : keys[0];
    }
  }
  return keys[hashTitle(seedText) % keys.length];
}

/* ── 形态：竖版书封（书架/图谱/作品库）、方形（小芯片）、横幅（扫榜条）。
   底图一律 3:4 创作；非竖版由展示层 slice 居中裁切取中段画面 ── */
export type FallbackCoverShape = "portrait" | "square" | "banner";

export interface FallbackCoverOptions {
  /** 题材/流派名：参与选图的关键词匹配（如「都市」「诡秘」） */
  genre?: string | null;
  shape?: FallbackCoverShape;
}

/* 同一本书只解析一次（同参命中缓存） */
const cache = new Map<string, string>();

/**
 * 按书名取兜底底图资产地址（无字，确定性：同书名恒同图）。
 * 与一代不同：返回的是打包资产 URL，不再是 data URI——叠字由展示层负责。
 */
export function fallbackCoverArt(title: string, options?: FallbackCoverOptions): string {
  const genre = options?.genre ?? "";
  const key = `${genre}\u0001${title}`;
  const cached = cache.get(key);
  if (cached) return cached;
  const seedText = genre ? `${genre}${title}` : title;
  const url = PLATE_SRC.get(pickPlateKey(seedText)) ?? "";
  cache.set(key, url);
  return url;
}

/* ── 海报式书名排版：逐字清洗 + 定宽换行，给 BookCover 的叠字层用 ── */
function cleanChars(title: string): string[] {
  return [...title].filter((c) => !/[\s，。,.\-—～~！!？?：:；;·「」]/.test(c));
}

function wrapLines(chars: string[], perLine: number, maxLines: number): string[] {
  const c = chars.slice(0, perLine * maxLines);
  const lines: string[] = [];
  for (let i = 0; i < c.length; i += perLine) lines.push(c.slice(i, i + perLine).join(""));
  return lines;
}

/** 书名换行：≤5 字一行，超了拆两行（每行 4 字），再长截断。 */
export function layoutFallbackTitle(title: string): string[] {
  const chars = cleanChars(title);
  if (chars.length === 0) return ["书", "名"];
  if (chars.length <= 5) return [chars.join("")];
  return wrapLines(chars, 4, 2);
}
