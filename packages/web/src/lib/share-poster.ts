/** Share images: real work, readable highlights, and a QR bound to the copied URL. */
import qrcode from "qrcode-generator";
import type { BookPosterData, PosterData, PosterStat, PosterTemplateId, WorkShareGraph } from "./api";
import type { ShareLandingTemplate } from "./share-landing";
import { posterGraphSvg } from "./share-poster-graph";
import { BUILTIN_REL_TYPE_ZH } from "./relation-labels";

const W = 1080, H = 1440;
const SERIF = "'Songti SC','STSong','Noto Serif SC',serif";
const SANS = "'PingFang SC','Microsoft YaHei',sans-serif";
const TOKENS = ["paper", "ink", "orange", "soft", "dark", "dim", "on-dark", "muted-dark", "green", "edge", "line", "focus"];
const color = (name: string) => `var(--share-poster-${name})`;
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const excerpt = (s: string, length: number) => { const chars = Array.from(s.trim()); return chars.slice(0, length).join("") + (chars.length > length ? "…" : ""); };
const number = (n: number) => n.toLocaleString("zh-CN");

export interface PosterOptions {
  shareUrl: string;
  graph?: WorkShareGraph | null;
  /** Embedded brand illustration, never a claimed original cover or character portrait. */
  illustration?: string;
  logo?: string;
}
const names: Record<PosterTemplateId, string> = { editorial: "书卷特刊", "world-map": "故事世界图谱", character: "人物档案", premiere: "作品首映" };
export const posterLandingTemplate: Record<PosterTemplateId, ShareLandingTemplate> = { editorial: "a", "world-map": "b", character: "a", premiere: "c" };
export const templateName = (id: PosterTemplateId) => names[id];
const fieldBy = (data: PosterData, labels: string[]) => data.lead?.fields.find(f => labels.some(label => f.label.includes(label)) && f.value.trim())?.value.trim() ?? "";
const profileSummary = (data: PosterData) => fieldBy(data, ["人设", "简介", "性格", "背景"]);
const profileDetails = (data: PosterData) => [
  { label: "人物目标", value: fieldBy(data, ["目标", "动机"]) },
  { label: "核心冲突", value: fieldBy(data, ["冲突"]) },
  { label: "能力与资源", value: fieldBy(data, ["能力", "资源"]) },
].filter(f => f.value);
export function eligibleTemplates(data: PosterData, graph?: WorkShareGraph | null): PosterTemplateId[] {
  const pool: PosterTemplateId[] = ["editorial", "premiere"];
  if (graph?.nodes.length && graph.edges.length) pool.push("world-map");
  if (data.lead?.name.trim() && profileSummary(data) && profileDetails(data).length >= 2) pool.push("character");
  return pool;
}
export function eligibleBookTemplates(graph?: WorkShareGraph | null): PosterTemplateId[] {
  return graph?.nodes.length && graph.edges.length ? ["editorial", "premiere", "world-map"] : ["editorial", "premiere"];
}
export function pickRandomTemplate(data: PosterData, graph?: WorkShareGraph | null, random = Math.random): PosterTemplateId {
  const pool = eligibleTemplates(data, graph);
  return pool[Math.min(pool.length - 1, Math.max(0, Math.floor(random() * pool.length)))];
}
export function pickBookTemplate(graph?: WorkShareGraph | null, random = Math.random): PosterTemplateId {
  const pool = eligibleBookTemplates(graph);
  return pool[Math.min(pool.length - 1, Math.max(0, Math.floor(random() * pool.length)))];
}

/** Four-module quiet zone, embedded locally; the encoded URL is the copied URL. */
export function posterQrSvg(shareUrl: string): string {
  const url = new URL(shareUrl);
  if (!/^https?:$/.test(url.protocol)) throw new Error("分享链接必须是 HTTP 或 HTTPS 地址。");
  const qr = qrcode(0, "M"); qr.addData(url.href); qr.make();
  const count = qr.getModuleCount(), span = count + 8;
  let path = "";
  for (let y = 0; y < count; y++) for (let x = 0; x < count; x++) if (qr.isDark(y, x)) path += `M${x + 4} ${y + 4}h1v1h-1z`;
  return `<svg xmlns="http://www.w3.org/2000/svg" data-share-qr="true" width="312" height="312" viewBox="0 0 ${span} ${span}" shape-rendering="crispEdges"><rect width="${span}" height="${span}" fill="var(--share-poster-paper)"/><path d="${path}" fill="var(--share-poster-ink)"/></svg>`;
}
function palette(): string {
  const style = getComputedStyle(document.documentElement);
  return TOKENS.map(name => {
    const value = style.getPropertyValue(`--share-poster-${name}`).trim();
    if (!value) throw new Error(`海报颜色令牌缺失：${name}`);
    return `--share-poster-${name}:${value}`;
  }).join(";");
}
interface Work { title: string; creator: string; source: "book" | "decon"; stats: PosterStat[] }
const pos = (top: number, rest = "") => `position:absolute;left:72px;right:72px;top:${top}px;${rest}`;
const label = (text: string) => `<div style="font:26px/1.5 ${SANS};letter-spacing:.12em;">${esc(text)}</div>`;
function title(text: string, top: number, height = 236, size = 104): string {
  return `<div data-poster-title="true" data-fit="true" style="${pos(top, `height:${height}px;font-size:${size}px;line-height:1.22;font-weight:600;overflow-wrap:anywhere;`)}">${esc(text)}</div>`;
}
function stats(items: PosterStat[], top: number): string {
  return `<div style="${pos(top, "display:flex;gap:32px;")}">${items.slice(0, 3).map(s => `<div style="flex:1;min-width:0;"><div data-fit="true" style="font:600 58px/1.2 ${SANS};height:72px;overflow-wrap:anywhere;">${esc(s.value)}</div><div style="font:28px/1.5 ${SANS};color:${color("dim")};margin-top:8px;">${esc(s.label)}</div></div>`).join("")}</div>`;
}
function footer(work: Work, options: PosterOptions, dark: boolean): string {
  const action = work.source === "book" ? "扫码，看见故事的世界" : "扫码，翻开这份拆解";
  return `<div style="${pos(1088, `border-top:2px solid ${color(dark ? "edge" : "line")};padding-top:16px;display:flex;justify-content:space-between;gap:36px;align-items:center;`)}">
    <div style="flex:1;min-width:0;font-family:${SANS};"><div style="font-size:27px;line-height:1.5;color:${color(dark ? "muted-dark" : "dim")};">${work.source === "book" ? "作者" : "分享者"} · ${esc(excerpt(work.creator, 22))}</div><div style="font-size:38px;line-height:1.5;margin:16px 0 12px;">${action} ↗</div><div style="font-size:25px;line-height:1.5;color:${color(dark ? "muted-dark" : "dim")};">用焚诀，${work.source === "book" ? "让故事从灵感走向成篇。" : "读懂故事，也写出自己的故事。"}</div></div>
    <div style="width:312px;flex-shrink:0;">${posterQrSvg(options.shareUrl)}</div>
  </div>`;
}
function frame(work: Work, id: PosterTemplateId, body: string, options: PosterOptions): string {
  const dark = id === "world-map";
  return `<div xmlns="http://www.w3.org/1999/xhtml" data-poster="${id}" style="width:${W}px;height:${H}px;position:relative;overflow:hidden;box-sizing:border-box;font-family:${SERIF};background:${color(dark ? "dark" : "paper")};color:${color(dark ? "on-dark" : "ink")};${palette()}">
    ${body}<div style="${pos(55, `display:flex;justify-content:space-between;align-items:center;font-family:${SANS};`)}"><div style="display:flex;align-items:center;gap:12px;font-size:48px;font-weight:600;">${options.logo ? `<img src="${esc(options.logo)}" alt="" width="64" height="64"/>` : ""}焚诀 <span style="font-size:25px;font-weight:400;margin-left:8px;">让故事生长</span></div>${label(work.source === "book" ? "原创作品 · " + names[id] : "拆书作品 · " + names[id])}</div>${footer(work, options, dark)}</div>`;
}
function editorial(work: Work): string {
  const book = work.source === "book", hero = work.stats[0];
  return `${title(work.title, 166)}<div style="${pos(420, `font-size:38px;line-height:1.5;color:${color("orange")};`)}">${book ? "一个念头，正在长成一个世界。" : "读完一本书，留下一个世界。"}</div>
    <div style="position:absolute;left:80px;top:535px;width:404px;height:435px;background:${color("ink")};color:${color("paper")};transform:rotate(-4deg);box-shadow:18px 18px 0 ${color("soft")};">
      <div style="position:absolute;inset:22px;border:1px solid ${color("edge")};"></div><div style="position:absolute;left:42px;top:38px;width:5px;height:355px;background:${color("orange")};"></div>
      <div style="position:absolute;left:74px;right:38px;top:50px;font:23px ${SANS};letter-spacing:.1em;">${book ? "STORY IN THE MAKING" : "NOTES ON A STORY"}</div>
      <div style="position:absolute;left:74px;top:128px;font-size:76px;line-height:1.3;">${book ? "故事<br/>正在发生" : "字里行间<br/>另有天地"}</div><div style="position:absolute;left:74px;bottom:44px;font:26px ${SANS};">${book ? "原创手记" : "拆书手记"} / 焚诀</div>
    </div>
    <div style="position:absolute;left:566px;right:72px;top:540px;">${hero ? `<div data-fit="true" style="height:115px;font:600 96px/1.1 ${SANS};overflow-wrap:anywhere;">${esc(hero.value)}</div><div style="font:30px/1.5 ${SANS};color:${color("dim")};">${esc(hero.label)}</div>` : `<div style="font-size:52px;line-height:1.4;">从作品出发<br/>看见创作</div>`}<div style="height:2px;background:${color("line")};margin:36px 0;"></div>${work.stats.slice(1, 3).map(s => `<div style="font:32px/1.65 ${SANS};margin:12px 0;"><b>${esc(s.value)}</b><br/><span style="color:${color("dim")};">${esc(s.label)}</span></div>`).join("")}</div>
    <div style="${pos(1020, `font:28px/1.5 ${SANS};color:${color("dim")};`)}">${book ? "创作进度 / 角色设定 / 故事世界" : "人物档案 / 世界图谱 / 故事写法"}</div>`;
}
function worldMap(work: Work, graph: WorkShareGraph): string {
  const nodes = new Map(graph.nodes.map(n => [n.id, n]));
  const relation = graph.edges.find(e => (BUILTIN_REL_TYPE_ZH[e.label] || /[\u4e00-\u9fff]/.test(e.label)) && /character|人物|角色/i.test(nodes.get(e.source)?.kind ?? "") && /character|人物|角色/i.test(nodes.get(e.target)?.kind ?? ""));
  const caption = relation ? `${nodes.get(relation.source)!.name} · ${BUILTIN_REL_TYPE_ZH[relation.label] ?? relation.label} · ${nodes.get(relation.target)!.name}` : "人物、地点与势力，由故事相连";
  return `${title(work.title, 164, 228, 98)}<div style="${pos(404, "font-size:38px;line-height:1.5;")}">一本书的人物与世界，在此相遇。</div>
  <div data-fit="true" style="${pos(482, `height:44px;font:30px/1.4 ${SANS};color:${color("focus")};white-space:nowrap;`)}">${esc(caption)}</div><div style="${pos(548)}">${posterGraphSvg(graph)}</div>
  <div style="${pos(1032, `display:flex;justify-content:space-between;font:28px/1.5 ${SANS};color:${color("muted-dark")};`)}"><span>${number(graph.nodes.length)} 个实体 · ${number(graph.edges.length)} 条关系</span><span>本书真实图谱</span></div>`;
}
function character(data: PosterData): string {
  const lead = data.lead!;
  return `${title(data.title, 157, 138, 60)}<div style="${pos(326, `font:26px ${SANS};color:${color("orange")};letter-spacing:.18em;`)}">故事之中，认识一个人</div>${title(lead.name, 382, 180, 144)}
    <div style="${pos(576, `border-left:5px solid ${color("orange")};padding-left:28px;font-size:38px;line-height:1.6;`)}">${esc(excerpt(profileSummary(data), 68))}</div>
    <div style="${pos(790, "display:flex;gap:44px;")}">${profileDetails(data).slice(0, 2).map(f => `<div style="flex:1;min-width:0;border-top:2px solid ${color("line")};padding-top:24px;"><div style="font:26px ${SANS};color:${color("dim")};margin-bottom:16px;">${f.label}</div><div style="font:32px/1.6 ${SANS};overflow-wrap:anywhere;">${esc(excerpt(f.value, 38))}</div></div>`).join("")}</div>
    <div style="${pos(1028, `font:26px ${SANS};color:${color("dim")};`)}">档案节选 · 扫码查看完整人物资料与关系</div>`;
}
function premiere(work: Work, illustration?: string): string {
  return `${illustration ? `<img src="${esc(illustration)}" alt="品牌水墨氛围插画" style="position:absolute;left:0;top:460px;width:1080px;height:620px;object-fit:cover;object-position:center;"/>` : `<div style="position:absolute;left:72px;right:72px;top:520px;height:400px;border-top:1px solid ${color("line")};border-bottom:1px solid ${color("line")};display:flex;align-items:center;justify-content:center;font-size:88px;color:${color("dim")};">让 故 事 生 长</div>`}
    ${title(work.title, 160, 260, 104)}<div style="${pos(426, `font-size:36px;line-height:1.5;color:${color("orange")};`)}">${work.source === "book" ? "从此，想象有了自己的名字。" : "走进故事，也看见故事如何诞生。"}</div>
    <div style="position:absolute;left:0;right:0;top:925px;height:205px;background:${color("paper")};opacity:.94;"></div>${stats(work.stats, 960)}
    ${illustration ? `<div style="position:absolute;right:72px;top:900px;font:20px ${SANS};color:${color("dim")};">焚诀 · 品牌氛围插画</div>` : ""}`;
}
function deconWork(data: PosterData): Work {
  return { title: data.title, creator: data.creatorName || "创作者", source: "decon", stats: data.stats.filter(s => !/tokens/i.test(s.label)).map(s => ({ value: s.value, label: s.label.split(" · ").at(-1) ?? s.label })).slice(0, 3) };
}
function bookWork(data: BookPosterData): Work {
  return { title: data.title, creator: data.creatorName || "创作者", source: "book", stats: [
    { value: number(data.chaptersWritten), label: "已写章节" },
    { value: data.totalWords >= 10000 ? `${(data.totalWords / 10000).toFixed(1)} 万` : number(data.totalWords), label: "累计字数" },
    { value: number(data.agentCount), label: "设定智能体" },
  ] };
}
export function buildPosterDocument(data: PosterData, id: PosterTemplateId, options: PosterOptions): string {
  if (!eligibleTemplates(data, options.graph).includes(id)) throw new Error("当前资料不适合这张海报，请更换模板。");
  const work = deconWork(data);
  const body = id === "editorial" ? editorial(work) : id === "world-map" ? worldMap(work, options.graph!) : id === "character" ? character(data) : premiere(work, options.illustration);
  return frame(work, id, body, options);
}
export function buildBookPosterDocument(data: BookPosterData, id: PosterTemplateId, options: PosterOptions): string {
  if (!eligibleBookTemplates(options.graph).includes(id)) throw new Error("当前资料不适合这张海报，请更换模板。");
  const work = bookWork(data);
  return frame(work, id, id === "editorial" ? editorial(work) : id === "world-map" ? worldMap(work, options.graph!) : premiere(work, options.illustration), options);
}

/** Fit complete titles against actual font metrics before serializing XHTML. */
async function rasterize(html: string): Promise<Blob> {
  await document.fonts.ready;
  const host = document.createElement("div");
  host.style.cssText = "position:fixed;left:-12000px;top:0;width:1080px;visibility:hidden;pointer-events:none;";
  host.innerHTML = html; document.body.append(host);
  let fitted: string;
  try {
    for (const el of host.querySelectorAll<HTMLElement>("[data-fit]")) {
      let size = parseFloat(getComputedStyle(el).fontSize);
      while ((el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1) && size > 12) el.style.fontSize = `${--size}px`;
    }
    fitted = new XMLSerializer().serializeToString(host.firstElementChild!);
  } finally { host.remove(); }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><foreignObject width="100%" height="100%">${fitted}</foreignObject></svg>`;
  const img = new Image(); img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`; await img.decode();
  const canvas = document.createElement("canvas"); canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext("2d"); if (!ctx) throw new Error("画布不可用。"); ctx.drawImage(img, 0, 0);
  return new Promise((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error("海报导出失败。")), "image/png"));
}
async function withAssets(id: PosterTemplateId, options: PosterOptions): Promise<PosterOptions> {
  const embed = async (path: string): Promise<string | undefined> => {
    try {
      const response = await fetch(`${import.meta.env.BASE_URL}${path}`, { signal: AbortSignal.timeout(8000) });
      if (!response.ok) return undefined;
      const blob = await response.blob();
      const url = await new Promise<string>((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result)); reader.onerror = reject; reader.readAsDataURL(blob); });
      const img = new Image(); img.src = url; await img.decode();
      return url;
    } catch { return undefined; }
  };
  const [logo, illustration] = await Promise.all([
    options.logo ? Promise.resolve(options.logo) : embed("skoob-logo.svg"),
    options.illustration || id !== "premiere" ? Promise.resolve(options.illustration) : embed("share/story-world.png"),
  ]);
  return { ...options, logo, illustration };
}
export async function renderPosterPng(data: PosterData, id: PosterTemplateId, options: PosterOptions): Promise<Blob> {
  return rasterize(buildPosterDocument(data, id, await withAssets(id, options)));
}
export async function renderBookPosterPng(data: BookPosterData, id: PosterTemplateId, options: PosterOptions): Promise<Blob> {
  return rasterize(buildBookPosterDocument(data, id, await withAssets(id, options)));
}
