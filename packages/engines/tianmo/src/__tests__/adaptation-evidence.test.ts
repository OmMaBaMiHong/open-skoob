import { expect, it } from "vitest";
import { buildAdaptationEvidence, marketForDirection, evidenceHash } from "../adaptation-evidence.js";
const now = new Date("2026-09-13T12:00:00Z");
it("keeps evidence hashes stable after JSONB reorders nested object keys",()=>{
  expect(evidenceHash({a:1,b:{x:2,y:3}})).toBe(evidenceHash({b:{y:3,x:2},a:1}));
});
function snapshot(domain: "news" | "fiction", boardId: string, capturedAt = now.toISOString()) {
  return { domain, boardId, capturedAt, status: "success", items: Array.from({length: 20}, (_, i) => ({
    id: `${boardId}-${i}`, title: domain === "news" ? `新闻${i}` : `作品${i}`, url: `https://${boardId}.example/${i}`,
    summary: "主角面对职业规则变化，需要重新组织资源与伙伴合作。", meta: { category: "都市" },
  })) };
}
it("includes fiction materials while keeping a news item with the same title separate", () => {
  const news = snapshot("news", "news"); news.items[0]!.title = "作品0";
  const context = buildAdaptationEvidence([news, snapshot("fiction", "fanqie")], now);
  expect(context.materials.filter(m => m.title === "作品0")).toHaveLength(2);
  expect(context.materials.find(m => m.domain === "fiction")?.heat.missing).toContain("未使用新闻信号");
});
it("does not invent growth or rating-count evidence from a single fiction snapshot", () => {
  const context = buildAdaptationEvidence([snapshot("fiction", "fanqie")], now);
  const market = marketForDirection(context, "fanqie", "long", "都市");
  expect(market.references).toHaveLength(5);
  expect(market.score.low).toBeLessThan(market.score.value);
  expect(market.score.missing.join(" ")).toContain("历史");
});
it("does not use a failed capture as a rank decrease", () => {
  const older = snapshot("news", "news", "2026-09-13T06:00:00Z");
  older.status = "failed";
  const context = buildAdaptationEvidence([snapshot("news", "news"), older], now);
  expect(context.materials[0]!.heat.missing.join(" ")).toContain("6小时");
});
it("never uses other platforms or categories as market support", () => {
  const context = buildAdaptationEvidence([snapshot("fiction", "fanqie")], now);
  expect(marketForDirection(context, "qidian", "long", "都市").references).toHaveLength(0);
  expect(marketForDirection(context, "fanqie", "long", "悬疑").references).toHaveLength(0);
});
it("does not refresh old source freshness just because it was collected again", () => {
  const fresh = snapshot("news", "news");
  Object.assign(fresh.items[0]!, { publishedAt: "2026-09-01T00:00:00Z" });
  const context = buildAdaptationEvidence([fresh], now);
  expect(context.materials.find(m => m.title === "新闻0")!.heat.value).toBeLessThan(60);
});
it("counts persistence only on days with valid comparable observations", () => {
  const rows = Array.from({length:7}, (_,day) => snapshot("fiction","fanqie",new Date(now.getTime()-day*86400000).toISOString()));
  for (const row of rows.slice(4)) row.items = row.items.slice(0,10);
  const context = buildAdaptationEvidence(rows,now);
  expect(context.books[0]!.score.high).toBeLessThanOrEqual(100);
});
it("does not infer novel growth when the captured ranking range changes", () => {
  const rows = Array.from({length:14}, (_,day) => snapshot("fiction","fanqie",new Date(now.getTime()-day*86400000).toISOString()));
  for (const row of rows.slice(7)) row.items = row.items.slice(0,15);
  const context = buildAdaptationEvidence(rows,now);
  expect(context.books[0]!.score.missing.join(" ")).toContain("趋势");
});
it("keeps books distinct when their detail URLs differ only by a novel query ID", () => {
  const row=snapshot("fiction","jjwxc");
  row.items.forEach((item,i)=>{item.url=`https://jjwxc.example/onebook.php?novelid=${i}`;});
  expect(buildAdaptationEvidence([row],now).books).toHaveLength(20);
});
it("does not infer genre trends from different boards in the two windows", () => {
  const rows = Array.from({length:14}, (_,day) => snapshot("fiction",day<7?"fanqie-new":"fanqie-old",new Date(now.getTime()-day*86400000).toISOString()));
  rows.forEach(row=>row.items.forEach((item,i)=>{if(i>10)item.meta.category="悬疑";}));
  const market=marketForDirection(buildAdaptationEvidence(rows,now),"fanqie","long","都市");
  expect(market.absoluteShareChange).toBeNull();
  expect(market.score.missing.join(" ")).toContain("趋势");
});
