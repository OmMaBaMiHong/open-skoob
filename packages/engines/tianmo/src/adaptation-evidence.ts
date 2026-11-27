import { createHash } from "node:crypto";
import { clipScore, known, unknown, weighted, median, medianEvidence, percentile, rankScore, shrinkRating, type EvidenceScore } from "./adaptation-scoring.js";

export interface AdaptationSnapshot {
  boardId: string; capturedAt: string; status: string; domain?: string;
  items: ReadonlyArray<Record<string, unknown>>;
}
export interface AdaptationMaterial {
  id: string; itemId: string; boardId: string; domain: "news" | "fiction";
  title: string; summary: string; url: string; meta: Record<string, unknown>;
  sourceHash: string; capturedAt: string; firstSeenAt: string;
  heat: EvidenceScore; sourceIds: string[];
  sourceRefs?: Array<{boardId:string;itemId:string;url:string}>;
}
interface Observation { snapshot: AdaptationSnapshot; item: Record<string, unknown>; rank: number; position: EvidenceScore }
export interface NovelReference {
  id: string; title: string; summary: string; url: string; category: string;
  platform: string; mode: "long" | "short"; score: EvidenceScore;
}
export interface AdaptationEvidence {
  materials: AdaptationMaterial[]; books: NovelReference[];
  snapshots: readonly AdaptationSnapshot[]; asOf: string; version: string;
}
const DAY = 86400000;
export const evidenceHash = (value: unknown): string => createHash("sha256").update(JSON.stringify(value,(_key,node:unknown) =>
  node && typeof node === "object" && !Array.isArray(node)
    ? Object.fromEntries(Object.entries(node).sort(([a],[b])=>a.localeCompare(b))) : node)).digest("hex");
const str = (x: unknown): string => typeof x === "string" ? x.trim() : "";
const metaOf = (item: Record<string, unknown>): Record<string, unknown> => item.meta && typeof item.meta === "object" && !Array.isArray(item.meta) ? item.meta as Record<string, unknown> : {};
const platformOf = (board: string): string => board.split("-")[0]!;
const modeOf = (board: string): "long" | "short" => /short|dianzhong|yanyan/u.test(board) ? "short" : "long";
const canonicalUrl = (url: string): string => { try { const u = new URL(url); u.searchParams.sort(); return `${u.origin}${u.pathname}${u.search}`; } catch { return url; } };
const itemKey = (item: Record<string, unknown>, domain?: string): string => domain === "fiction"
  ? `fiction:${canonicalUrl(str(item.url)) || str(item.id)}:${str(item.title)}:${str(metaOf(item).author)}`
  : `news:${str(item.title).replace(/\s+/gu, "").toLowerCase()}`;
const categoryOf = (item: Record<string, unknown>): string => str(metaOf(item).category).split(/[·/、>]/u)[0]?.trim() ?? "";
const validDate = (value: unknown): number | null => { const n = Date.parse(str(value)); return Number.isFinite(n) ? n : null; };

/** Snapshot facts only: no private scan report, inferred chapters, or model-supplied popularity. */
export function buildAdaptationEvidence(input: readonly AdaptationSnapshot[], now = new Date()): AdaptationEvidence {
  const cutoff = now.getTime() - 14*DAY;
  const snapshots = input.filter(s => s.status === "success" && Date.parse(s.capturedAt) >= cutoff && Date.parse(s.capturedAt) <= now.getTime())
    .sort((a,b) => Date.parse(b.capturedAt)-Date.parse(a.capturedAt));
  const latest = new Map<string, AdaptationSnapshot>();
  const observed = new Map<string, Observation[]>();
  for (const s of snapshots) {
    if (!latest.has(s.boardId)) latest.set(s.boardId,s);
    s.items.forEach((item,index) => {
      if (!str(item.title)) return;
      const key = itemKey(item,s.domain), list = observed.get(key) ?? [];
      list.push({ snapshot: s, item, rank: index+1, position: rankScore(index+1,s.items.length,metaOf(item).captureComplete !== false) });
      observed.set(key,list);
    });
  }
  const materials: AdaptationMaterial[] = [], books: NovelReference[] = [];
  for (const [key, observations] of observed) {
    const current = observations.filter(o => latest.get(o.snapshot.boardId) === o.snapshot && now.getTime()-Date.parse(o.snapshot.capturedAt) <= 3*DAY);
    if (!current.length) continue;
    const best = [...current].sort((a,b) => str(b.item.summary).length-str(a.item.summary).length)[0]!;
    const { item, snapshot } = best;
    const domain = snapshot.domain === "fiction" ? "fiction" : "news";
    const id = `material-${evidenceHash(key).slice(0,24)}`;
    const firstSeen = Math.min(...observations.map(o => Date.parse(o.snapshot.capturedAt)));
    const published = validDate(item.publishedAt) ?? validDate(metaOf(item).publishedAt);
    const deltas: number[] = [];
    for (const currentRow of current) {
      const before = observations.find(o => o.snapshot.boardId === currentRow.snapshot.boardId
        && Math.abs(Date.parse(currentRow.snapshot.capturedAt)-Date.parse(o.snapshot.capturedAt)-6*3600000) <= 3600000
        && o.snapshot.items.length === currentRow.snapshot.items.length);
      if (before && !before.position.missing.length && !currentRow.position.missing.length) deltas.push(currentRow.position.value-before.position.value);
    }
    const origins = new Set(current.filter(o => now.getTime()-Date.parse(o.snapshot.capturedAt) <= DAY).flatMap(o => {
      try { return [str(metaOf(o.item).sourceGroup) || new URL(str(o.item.url)).hostname.replace(/^www\./u, "")]; } catch { return []; }
    }));
    const heat = domain === "fiction" ? unknown("未使用新闻信号") : weighted([
      [medianEvidence(current.map(o => o.position),"新闻榜位不足"),6/15],
      [origins.size ? known(100*Math.min((origins.size-1)/4,1)) : unknown("缺少独立来源"),4/15],
      [deltas.length ? known(clipScore(50+median(deltas))) : unknown("缺少可比6小时快照"),3/15],
      // First-seen is an explicitly weaker proxy; it must not masquerade as publication time.
      [published === null ? unknown("发布时间未知，首次采集仅作参考") : known(100*2**(-Math.max(now.getTime()-published,0)/(72*3600000))),2/15],
    ]);
    const material: AdaptationMaterial = {
      id, itemId: str(item.id), boardId: snapshot.boardId, domain, title: str(item.title), summary: str(item.summary),
      url: str(item.url), meta: metaOf(item), capturedAt: snapshot.capturedAt, firstSeenAt: new Date(firstSeen).toISOString(),
      heat, sourceIds: [...new Set(current.map(o => o.snapshot.boardId))],
      sourceRefs:current.map(o=>({boardId:o.snapshot.boardId,itemId:str(o.item.id),url:str(o.item.url)})),
      sourceHash: evidenceHash([domain,str(item.title),str(item.summary),str(item.url),metaOf(item)]),
    };
    materials.push(material);
    if (domain !== "fiction") continue;
    // One latest observation per day/board, so frequent captures cannot amplify votes.
    const daily = new Map<string,Observation>();
    for (const o of observations) {
      const day = o.snapshot.capturedAt.slice(0,10), k = `${o.snapshot.boardId}:${day}`;
      if (!daily.has(k)) daily.set(k,o);
    }
    const comparable = [...daily.values()].filter(o => !o.position.missing.length
      && !o.snapshot.items.some(i => metaOf(i).captureComplete === false)
      && o.snapshot.items.length === latest.get(o.snapshot.boardId)?.items.length);
    const recent = comparable.filter(o => Date.parse(o.snapshot.capturedAt) > now.getTime()-7*DAY);
    const prior = comparable.filter(o => Date.parse(o.snapshot.capturedAt) <= now.getTime()-7*DAY);
    const recentDays = new Set(recent.map(o => o.snapshot.capturedAt.slice(0,10)));
    const boards = new Set(observations.map(o => o.snapshot.boardId));
    const validDays = new Set(snapshots.filter(s => boards.has(s.boardId) && s.items.length >= 15
      && s.items.length === latest.get(s.boardId)?.items.length && !s.items.some(i => metaOf(i).captureComplete === false)
      && Date.parse(s.capturedAt) > now.getTime()-7*DAY).map(s => s.capturedAt.slice(0,10)));
    const r = medianEvidence(recent.map(o => o.position),"缺少小说榜位");
    const p = validDays.size >= 4 ? known(100*recentDays.size/validDays.size) : unknown("持续在榜历史不足4天");
    const growthByBoard = [...boards].flatMap(board => {
      const currentRows = recent.filter(o => o.snapshot.boardId === board), previousRows = prior.filter(o => o.snapshot.boardId === board);
      return currentRows.length >= 4 && previousRows.length >= 4
        ? [median(currentRows.map(o => o.position.value))-median(previousRows.map(o => o.position.value))] : [];
    });
    const g = growthByBoard.length ? known(clipScore(50+median(growthByBoard))) : unknown("上升趋势缺少同榜同范围的两个7天窗口");
    const meta = metaOf(item);
    const rating = typeof meta.rating === "number" ? meta.rating : null, count = typeof meta.ratingCount === "number" ? meta.ratingCount : null;
    const peers = snapshot.items.filter(peer => categoryOf(peer) === categoryOf(item)).map(metaOf)
      .filter(m => typeof m.rating === "number" && typeof m.ratingCount === "number" && (m.ratingCount as number) > 0);
    let u = unknown("缺少同平台有效评分及评分人数");
    if (rating !== null && count !== null && count > 0 && peers.length >= 15) {
      const mean = peers.reduce((n,m) => n+(m.rating as number),0)/peers.length;
      u = known(percentile(shrinkRating(rating,count,mean),peers.map(m => shrinkRating(m.rating as number,m.ratingCount as number,mean))));
    }
    books.push({ id, title: material.title, summary: material.summary, url: material.url, category: categoryOf(item),
      platform: platformOf(snapshot.boardId), mode: modeOf(snapshot.boardId), score: weighted([[r,.5],[p,.2],[g,.2],[u,.1]]) });
  }
  const asOf = now.toISOString();
  // Context revisions change with source facts/day windows, not every refresh timestamp.
  const version = evidenceHash([asOf.slice(0,10),materials.map(m => [m.id,m.sourceHash,Math.floor(m.heat.value/5)]),books.map(b => [b.id,b.category,b.score])]);
  return { materials, books, snapshots, asOf, version };
}

export function marketForDirection(context: AdaptationEvidence, platform: string, mode: "long" | "short", category: string) {
  const relevant = context.books.filter(b => b.platform === platform && b.mode === mode && b.category === category && b.summary);
  const references = [...relevant].sort((a,b) => b.score.low-a.score.low || a.id.localeCompare(b.id)).slice(0,5);
  const refs = references.length >= 3 ? medianEvidence(references.map(b => b.score),"缺少参考作品") : unknown("同题材独立参考作品不足3本");
  const now = Date.parse(context.asOf);
  const ranges = new Map<string,number>();
  for(const s of context.snapshots) if(!ranges.has(s.boardId)) ranges.set(s.boardId,s.items.length);
  const matching = context.snapshots.filter(s => s.domain === "fiction" && platformOf(s.boardId) === platform && modeOf(s.boardId) === mode
    && s.items.length >= 15 && s.items.length === ranges.get(s.boardId) && !s.items.some(i => metaOf(i).captureComplete === false));
  function distribution(start: number, end: number, boards?:Set<string>) {
    const bookCategories = new Map<string,string>(), days = new Set<string>();
    for (const s of matching) {
      if(boards && !boards.has(s.boardId)) continue;
      const time = Date.parse(s.capturedAt); if (time < start || time >= end) continue;
      days.add(s.capturedAt.slice(0,10));
      for (const item of s.items) if (!bookCategories.has(itemKey(item,"fiction")) && categoryOf(item)) bookCategories.set(itemKey(item,"fiction"),categoryOf(item));
    }
    const counts = new Map<string,number>();
    for (const c of bookCategories.values()) counts.set(c,(counts.get(c) ?? 0)+1);
    return { shares: new Map([...counts].map(([c,n]) => [c,n/bookCategories.size])), days: days.size, size: bookCategories.size };
  }
  const recent = distribution(now-7*DAY,now+1);
  const share = recent.shares.get(category);
  const prevalence = recent.days >= 4 && recent.size >= 15 && recent.shares.size >= 2 && share !== undefined
    ? known(percentile(share,[...recent.shares.values()])) : unknown("题材分布样本或历史不足");
  const comparableBoards = new Set([...ranges.keys()].filter(board => {
    const rows=matching.filter(s=>s.boardId===board);
    const recentDays=new Set(rows.filter(s=>Date.parse(s.capturedAt)>=now-7*DAY).map(s=>s.capturedAt.slice(0,10)));
    const previousDays=new Set(rows.filter(s=>Date.parse(s.capturedAt)<now-7*DAY).map(s=>s.capturedAt.slice(0,10)));
    return recentDays.size>=4 && previousDays.size>=4;
  }));
  const trendRecent=distribution(now-7*DAY,now+1,comparableBoards), previous=distribution(now-14*DAY,now-7*DAY,comparableBoards);
  const categories = [...new Set([...trendRecent.shares.keys(),...previous.shares.keys()])];
  const deltas = categories.map(c => (trendRecent.shares.get(c) ?? 0)-(previous.shares.get(c) ?? 0));
  const trendShare=trendRecent.shares.get(category);
  const trend = trendRecent.size >= 15 && previous.size >= 15 && categories.length >= 2 && trendShare !== undefined
    ? known(percentile(trendShare-(previous.shares.get(category) ?? 0),deltas)) : unknown("题材趋势缺少同榜同范围的可比历史");
  return { score: weighted([[refs,.5],[prevalence,.3],[trend,.2]]), references,
    platform, mode, category, asOf: context.asOf, sampleCount: recent.size,
    absoluteShareChange: trend.missing.length ? null : trendShare!-(previous.shares.get(category) ?? 0),
  };
}
