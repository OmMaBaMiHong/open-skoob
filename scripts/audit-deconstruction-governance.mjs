/** Read-only preview from an exported snapshot. No database or model calls. */
import { readFile, writeFile } from "node:fs/promises";
import { governRelationObservations, computePlotWeights, currentVocabulary, PLOT_WEIGHT_VERSION } from "../packages/core/dist/index.js";

const [snapshotPath, outputPath] = process.argv.slice(2);
if (!snapshotPath) throw new Error("Usage: node scripts/audit-deconstruction-governance.mjs snapshot.json [report.json]");
const snapshot = JSON.parse(await readFile(snapshotPath, "utf8"));
const identities = new Map();
for (const entity of snapshot.entities) identities.set(entity.name, [...(identities.get(entity.name) ?? []), entity]);
const observations = snapshot.relations.filter(row => identities.get(row.source)?.length === 1 && identities.get(row.target)?.length === 1);
const governed = governRelationObservations(observations);
const neighbors = new Map(snapshot.entities.map(row => [row.name, new Set()]));
for (const row of governed.relations) {
  if (row.source === row.target) continue;
  neighbors.get(row.source)?.add(row.target);
  neighbors.get(row.target)?.add(row.source);
}
const provisional = computePlotWeights(snapshot.entities.map(entity => ({
  name: entity.name, appearances: entity.appearances, degree: neighbors.get(entity.name)?.size ?? 0,
  firstChapter: entity.firstChapter ?? 0, lastChapter: entity.lastChapter ?? 0,
  // Legacy snapshot lacks verified relation-time evidence; never invent hidden-boss chronology.
  networkFirstChapter: entity.firstChapter ?? 0,
})), snapshot.totalChapters);
const pendingKinds = new Map();
for (const row of governed.pending) pendingKinds.set(row.kind, (pendingKinds.get(row.kind) ?? 0) + 1);
const report = {
  capturedAt: snapshot.capturedAt, graphId: snapshot.graphId, sourceRevision: snapshot.book?.sourceRevision,
  mode: "read-only-known-vocabulary-preview", weightVersion: PLOT_WEIGHT_VERSION,
  limitation: "未知类型仍待治理，旧边缺少可核实章节证据。分数仅供比较，不能作为最终档案模型准入或 Token 预算。",
  entities: snapshot.entities.length, originalEdges: snapshot.relations.length,
  knownVocabularyTypes: currentVocabulary().relations.length,
  knownObservations: observations.length - governed.pending.length,
  knownCanonicalEdges: governed.relations.length,
  duplicateKnownObservations: observations.length - governed.pending.length - governed.relations.length,
  ambiguousEndpoints: snapshot.relations.length - observations.length,
  pendingObservations: governed.pending.length,
  pendingKinds: [...pendingKinds].sort((a,b)=>b[1]-a[1]).map(([kind,count])=>({kind,count})),
  oldTimeEvidenceCoverage: snapshot.relations.filter(row=>row.evidenceFirstChapter!=null).length,
  provisionalAbove80: provisional.filter(row=>row.plotWeight>=80).length,
  provisionalTop: provisional.sort((a,b)=>b.plotWeight-a.plotWeight).slice(0,30),
  example: {
    source: "杨间", target: "张伟",
    before: snapshot.relations.filter(row=>row.source==="杨间" && row.target==="张伟").map(row=>({kind:row.kind,type:row.oldType})),
    confirmed: governed.relations.filter(row=>row.source==="杨间" && row.target==="张伟").map(row=>({kind:row.kind,rawKinds:row.rawKinds,evidenceCount:row.evidenceSummaries.length})),
    pending: governed.pending.filter(row=>row.source==="杨间" && row.target==="张伟").map(row=>row.kind),
  },
};
const output=JSON.stringify(report,null,2)+"\n";
if(outputPath) await writeFile(outputPath,output); else process.stdout.write(output);
