import { NodeCardStore } from "./src/api/tianyan-engine/services/node-card-store.js";
import { ingestGraphEntitiesToCards } from "./src/api/tianyan-engine/services/entity-card-ingest.js";
import { fetchJson } from "./src/hooks/use-api.js";
const graphId = "4f24e286-e0d8-4c4d-937d-30f7187962b2";
const bookId = "诡异复苏-舔狗有只吞噬狗";
const data = await fetchJson<{ nodes?: Array<{ id: string; label: string; type?: string; attributes?: string; summary?: string }> }>(
  `/api/v1/tianyan/graph/data/${graphId}`,
);
const store = new NodeCardStore({ path: "/Users/wade/work-space/pi/.skoob/tianmo.db" });
const count = ingestGraphEntitiesToCards({ bookId, nodes: data?.nodes ?? [], store });
console.log("written:", count);
const all = store.listNodeCards(bookId);
const types = new Map<string, number>();
for (const c of all) types.set(c.cardType, (types.get(c.cardType) ?? 0) + 1);
console.log("types:", JSON.stringify(Object.fromEntries(types)));
const hei = store.searchNodeCards(bookId, "异调", 2);
console.log("异调局卡:", hei.map(c => `${c.cardType}:${c.name}:${c.summary.slice(0, 30)}`));
