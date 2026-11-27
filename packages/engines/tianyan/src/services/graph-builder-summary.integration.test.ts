import { afterAll, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { GraphBuilderService } from "./graph-builder.js";
import { Neo4jService } from "../storage/neo4j.js";

const testUri = process.env.SKOOB_TEST_NEO4J_URI?.trim();
const testPassword = process.env.SKOOB_TEST_NEO4J_PASSWORD;
const testUser = process.env.SKOOB_TEST_NEO4J_USER || "neo4j";
const useLocalNeo4j = process.env.RUN_NEO4J_TESTS === "1"
  && Boolean(testUri && testPassword)
  && (() => {
    try {
      const parsed = new URL(testUri!);
      return ["bolt:", "neo4j:"].includes(parsed.protocol)
        && ["localhost", "127.0.0.1", "::1"].includes(parsed.hostname.replace(/^\[|\]$/gu, ""));
    } catch {
      return false;
    }
  })();

const neo4j = useLocalNeo4j
  ? new Neo4jService({ uri: testUri!.replace(/^bolt:\/\/localhost/u, "bolt://127.0.0.1"), user: testUser, password: testPassword! })
  : null;
const graphId = `graph-builder-summary-test-${randomUUID()}`;
const foreignGraphId = `${graphId}-foreign`;
const largeText = "档".repeat(20_000);
const largeAttributes = Array.from({ length: 40 }, () => "属性描述".repeat(80));

afterAll(async () => {
  if (neo4j) {
    await neo4j.executeWrite("MATCH (n) WHERE n.graph_id IN [$graphId, $foreignGraphId] DETACH DELETE n", { graphId, foreignGraphId });
    await neo4j.close();
  }
});

it.runIf(useLocalNeo4j)("real Neo4j pages through complete graph fields without multiplying large records", async () => {
  const db = neo4j!;
  await db.executeWrite(
    `CREATE (g:Graph {id: $graphId, graph_id: $graphId})
     WITH g
     UNWIND range(1, 280) AS i
     CREATE (n:Entity {graph_id: $graphId, name: '角色' + toString(i), type: '人类', plot_weight: i,
                       summary: '摘要' + toString(i), persona: $largeText, bio: $largeText, profile_extra: $largeText, attributes: $largeAttributes})
     CREATE (g)-[:HAS_ENTITY]->(n)`,
    { graphId, largeText, largeAttributes },
  );
  await db.executeWrite(
    `MATCH (g:Graph {graph_id: $graphId})
     WITH g
     UNWIND range(1, 35) AS i
     CREATE (t:EntityType {graph_id: $graphId, name: '类型' + toString(i), description: $largeText, attributes: $largeAttributes})
     CREATE (g)-[:HAS_TYPE]->(t)`,
    { graphId, largeText, largeAttributes },
  );
  await db.executeWrite(
    `MATCH (a:Entity {graph_id: $graphId, name: '角色40'}), (b:Entity {graph_id: $graphId, name: '角色39'}),
           (outside:Entity {graph_id: $graphId, name: '角色1'})
     CREATE (a)-[:KNOWS]->(b), (a)-[:KNOWS]->(b), (a)-[:KNOWS]->(outside)
     CREATE (foreign:Entity {graph_id: $foreignGraphId, name: '外图角色'})
     CREATE (a)-[:KNOWS]->(foreign)`,
    { graphId, foreignGraphId },
  );

  const read = vi.spyOn(db, "executeRead");
  const builder = new GraphBuilderService(db, {} as never, {} as never);
  const snapshot = await builder.loadBookTemplate(graphId);
  expect(snapshot.entityTypes).toHaveLength(35);
  expect(snapshot.entities).toHaveLength(280);
  expect(snapshot.entities.every(entity => entity.persona === largeText)).toBe(true);
  expect(snapshot.entityTypes.every(type => type.description === largeText && type.attributes?.length === 40)).toBe(true);
  expect(snapshot.relations).toEqual(expect.arrayContaining([
    { source: "角色40", target: "角色39", relation: "KNOWS" },
    { source: "角色40", target: "角色1", relation: "KNOWS" },
  ]));
  expect(snapshot.relations).toHaveLength(2);
  expect(read).toHaveBeenCalledTimes(5);
  const resultPages = await Promise.all(read.mock.results.map(result => result.value));
  expect(resultPages.every(page => page.length <= 128)).toBe(true);
  expect(resultPages.reduce((total, page) => total + page.length, 0)).toBe(318);
  expect(JSON.stringify(resultPages)).not.toContain("profile_extra");
  read.mockRestore();
});
