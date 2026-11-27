/** Restore a legacy scope-truncated source. Dry run by default; never invokes a model. */
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import assert from "node:assert/strict";
import { parseDocument } from "../../packages/core/dist/agent/general/document-parser.js";
import { runGeneralDeconstruction } from "../../packages/core/dist/agent/general/workflow-adapter.js";
import { readSourceRow, readSourceOriginal, readCanonical, readAnalysisFile, putAnalysisFile, putCanonical,
  registerSource, readDeconstructionState, isDeconstructionExecuting, readSourceManifest, uploadSource, requirePool,
  claimDeconstructionExecution, pausePartialDeconstruction } from "../../packages/core/dist/db/index.js";
import { createTianwangNovelIndex } from "../../packages/studio/node_modules/@skoob/tianwang/dist/index.js";
import neo4j from "../../packages/core/node_modules/neo4j-driver/lib/index.js";

const sourceId = process.argv[2];
assert(sourceId?.startsWith("general-"), "Pass the exact legacy general source ID");
const apply = process.argv.includes("--apply");
const sha = text => createHash("sha256").update(text).digest("hex");
const source = await readSourceRow(sourceId), state = await readDeconstructionState(sourceId);
assert(source && state && !await isDeconstructionExecuting(sourceId), "Source must be idle");
const oldTrace = JSON.parse(await readAnalysisFile(sourceId, "general-source-trace.json"));
assert(oldTrace.scope.kind === "chapters", "Only a legacy partial source can be repaired");
const oldIndex = JSON.parse(await readAnalysisFile(sourceId, "story/index/tianwang-index.v2.json"));
const bytes = await readSourceOriginal(sourceId, source.originalFileName);
assert.equal(sha(bytes), source.originalSha256);
const parsed = await parseDocument({ bytes, filename: source.originalFileName, encoding: source.sourceEncoding });
const chars = Array.from(parsed.text), sections = new Map();
for (const item of parsed.segments) {
  let section = sections.get(item.chapterId);
  if (!section) { section = { chapterId: item.chapterId, title: item.title, text: "", spans: [] }; sections.set(item.chapterId, section); }
  section.text += chars.slice(item.start, item.end).join("");
  section.spans.push({ attachmentId: oldTrace.source.id, revision: oldTrace.source.revision, chapterId: item.chapterId, start: item.start, end: item.end });
}
const files = new Map(); let canonical, record;
const ref = { kind: "source", id: sourceId, revision: 1 };
await runGeneralDeconstruction({ ownerId: source.ownerUserId, sessionId: "repair", runId: "repair", stepKey: "repair" },
  { source: ref, scope: oldTrace.scope }, {
    loadSource: async () => ({ ref, filename: source.originalFileName, originalBytes: bytes, sections: [...sections.values()] }),
    existing: async () => null, recordExternal: async () => {}, start: async () => ({ title: source.title, chapterCount: 0 }),
    writer: () => ({ putOriginal: async (_name, restored) => assert.equal(sha(restored), source.originalSha256),
      putCanonical: async text => { canonical = text; }, putAnalysisFile: async (path, text) => { files.set(path, text); }, register: async row => { record = row; } }),
  });
const trace = JSON.parse(files.get("general-source-trace.json")); trace.source = oldTrace.source;
files.set("general-source-trace.json", JSON.stringify(trace));
const chapters = JSON.parse(files.get("chapters/index.json"));
assert(chapters.length > source.chapterCount, "Full source must include additional chapters");
for (const chapter of oldIndex.chapters) {
  assert.equal(sha(files.get(chapter.sourcePath)), chapter.contentSha256, `Preserve prior evidence: ${chapter.sourcePath}`);
}
const pages = chapters.map(chapter => {
  const safe = chapter.title.replace(/[\\/:*?"<>|]/gu, "-").replace(/\s+/gu, "-").slice(0,96) || "chapter";
  const path = `chapters/${String(chapter.number).padStart(4,"0")}_${safe}.md`, content = files.get(path);
  assert(content);
  return { page: chapter.number, kind: "chapter", chapterNumber: chapter.number, title: chapter.title, sourcePath: path, startOffset: 0, endOffset: content.length, content };
});
const index = { ...createTianwangNovelIndex({ bookId: sourceId, title: source.title, pages, volumes: [] }), sourceRevision: record.canonicalSha256 };
files.set("story/index/tianwang-index.v2.json", JSON.stringify(index));
const selected = trace.chapterMap.filter(chapter => oldTrace.scope.chapterIds.includes(chapter.chapterId)).map(chapter => chapter.number);
files.set("deconstruction-scope.json", JSON.stringify({ chapterNumbers: selected }));
const report = { sourceId, previousChapters: source.chapterCount, chapters: chapters.length, preservedEvidenceChapters: oldIndex.chapters.length, analyzedChapters: selected.length, originalSha256: source.originalSha256 };
console.log(JSON.stringify({ ...report, apply }));
if (!apply) process.exit(0);
const execution = await claimDeconstructionExecution(sourceId); assert(execution, "Source became busy");
const pool = requirePool();
const backup = resolve(".skoob/repair-backups", `${Date.now()}-${sourceId}`);
await mkdir(backup, { recursive: true });
const oldFiles = {};
for (const path of new Set([...files.keys(), ...oldIndex.chapters.map(chapter => chapter.sourcePath)])) oldFiles[path] = await readAnalysisFile(sourceId, path);
const catalog = (await pool.query("SELECT * FROM book_catalog WHERE slug=$1", [sourceId])).rows;
const assets = (await pool.query("SELECT * FROM asset WHERE slug=$1 OR slug LIKE $2", [sourceId, `novel-source-${sourceId}-%`])).rows;
await writeFile(resolve(backup, "backup.json"), JSON.stringify({ source, state, catalog, assets, canonical: await readCanonical(sourceId), files: oldFiles, manifest: await readSourceManifest(sourceId, source.canonicalSha256) }));
const driver = neo4j.driver(process.env.SKOOB_NEO4J_URI ?? process.env.NEO4J_URI, neo4j.auth.basic(process.env.SKOOB_NEO4J_USER ?? process.env.NEO4J_USER, process.env.SKOOB_NEO4J_PASSWORD ?? process.env.NEO4J_PASSWORD));
const graph = driver.session();
try {
  const oldChapters = (await graph.run("MATCH (c:Chapter {graph_id:$id}) RETURN properties(c) AS chapter ORDER BY c.number", {id:sourceId})).records.map(r=>r.get("chapter"));
  await writeFile(resolve(backup, "chapter-nodes.json"), JSON.stringify(oldChapters));
  for (const [path,text] of files) await putAnalysisFile(sourceId,path,text);
  await putCanonical(sourceId,canonical); await registerSource({...record,author:source.author});
  assert(await uploadSource({slug:sourceId,sourceRevision:record.canonicalSha256,chapters:pages.map(p=>({path:p.sourcePath,content:p.content}))}));
  // Only add missing skeleton nodes: existing summaries, IDs, evidence and relationships stay intact.
  await graph.run("MATCH (g:Graph {graph_id:$id}) UNWIND $chapters AS item MERGE (c:Chapter {graph_id:$id, number:item.number}) ON CREATE SET c.title=item.title, c.chapter_id=item.id MERGE (g)-[:HAS_CHAPTER]->(c)",
    {id:sourceId,chapters:index.chapters.map(c=>({number:neo4j.int(c.chapterNumber),title:c.title,id:c.id}))});
  const after=(await graph.run("MATCH (c:Chapter {graph_id:$id}) WHERE c.summary IS NOT NULL AND c.summary <> '' RETURN count(c) AS n",{id:sourceId})).records[0].get("n").toNumber();
  assert.equal(after,selected.length);
  await pool.query("UPDATE book_catalog SET stage='profiling', deconstruction_status='in_progress', failed_stage=NULL, failed_reason=NULL WHERE slug=$1",[sourceId]);
  await pausePartialDeconstruction({slug:sourceId,scopeChapters:selected.length,bookChapters:chapters.length,agentCount:state.agentCount});
  await pool.query("UPDATE tianwang_source SET state='undeconstructed' WHERE source_id=$1",[sourceId]);
  // Withdraw the premature complete-book label without deleting the partial skill or its content.
  await pool.query("UPDATE asset SET lifecycle='building' WHERE slug=$1 OR (type='skill' AND slug LIKE $2)",[sourceId,`novel-source-${sourceId}-%`]);
  assert.equal(sha(await readSourceOriginal(sourceId,source.originalFileName)),source.originalSha256);
  await writeFile(resolve(backup,"result.json"),JSON.stringify(report));
  console.log(JSON.stringify({...report,backup,restored:true}));
} finally { await graph.close(); await driver.close(); await execution.release(); await pool.end(); }
