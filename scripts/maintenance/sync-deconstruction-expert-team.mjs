// node --env-file=.env --import tsx scripts/maintenance/sync-deconstruction-expert-team.mjs <slug> [--apply]
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import neo4j from "../../packages/core/node_modules/neo4j-driver/lib/index.js";
import { readSourceRow, readDeconstructionState, queryStrict, closePool, claimDeconstructionExecution,
  isDeconstructionExecuting } from "../../packages/core/dist/db/index.js";
import { syncDeconstructionExpertTeam } from "../../packages/studio/src/api/deconstruction-expert-team.ts";

const slug = process.argv[2];
assert(slug && /^[a-z0-9][a-z0-9._-]{0,127}$/.test(slug), "Pass an exact source slug");
const apply = process.argv.includes("--apply");
const driver = neo4j.driver(process.env.SKOOB_NEO4J_URI ?? process.env.NEO4J_URI,
  neo4j.auth.basic(process.env.SKOOB_NEO4J_USER ?? process.env.NEO4J_USER, process.env.SKOOB_NEO4J_PASSWORD ?? process.env.NEO4J_PASSWORD));
const graph = { executeRead: async (cypher, params) => {
  const session = driver.session();
  try { return (await session.run(cypher, params)).records.map(row => row.toObject()); }
  finally { await session.close(); }
} };
let execution;
try {
  const source = await readSourceRow(slug), state = await readDeconstructionState(slug);
  assert(source && state && !await isDeconstructionExecuting(slug), "Source must exist and be idle");
  const rows = await graph.executeRead(`MATCH (:Graph {graph_id:$graphId})-[:HAS_ENTITY]->(e:Entity)
    WHERE coalesce(e.persona,'')<>'' RETURN properties(e) AS entity`, { graphId: slug });
  const agents = await queryStrict("SELECT * FROM agent WHERE origin=$1", [`book:${slug}`]);
  console.log(JSON.stringify({ slug, title: source.title, graphProfiles: rows.length, rosterBefore: agents.length, scope: state.scopeChapters, total: source.chapterCount, apply }));
  if (apply) {
    execution = await claimDeconstructionExecution(slug); assert(execution, "Source became busy");
    const assets = await queryStrict("SELECT * FROM asset WHERE type='book' AND slug=$1", [slug]);
    const backup = resolve(".skoob/repair-backups", `${Date.now()}-${slug}-expert-team`);
    await mkdir(backup, { recursive: true });
    await writeFile(resolve(backup, "before.json"), JSON.stringify({ source, state, assets, agents, profiles: rows }, null, 2));
    const count = await syncDeconstructionExpertTeam(graph, slug);
    assert.deepEqual(await readSourceRow(slug), source);
    assert.deepEqual(await readDeconstructionState(slug), state);
    console.log(JSON.stringify({ synced: count, backup, preservedSourceAndProgress: true }));
  }
} finally { await execution?.release(); await driver.close(); await closePool(); }
