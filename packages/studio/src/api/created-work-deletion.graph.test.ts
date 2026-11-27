import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { Neo4jService } from "@skoob/tianyan";
import { CREATED_WORK_GRAPH_DELETE } from "./created-work-deletion.js";

it.runIf(Boolean(process.env.SKOOB_TEST_NEO4J_URI && process.env.SKOOB_TEST_NEO4J_PASSWORD))("deletes real owned graph nodes and edges while preserving a shared mother graph", async () => {
  const graph = new Neo4jService({ uri: process.env.SKOOB_TEST_NEO4J_URI!, user: process.env.SKOOB_TEST_NEO4J_USER || "neo4j", password: process.env.SKOOB_TEST_NEO4J_PASSWORD! });
  const marker = `work-delete-test-${randomUUID()}`;
  try {
    for (const preserveSource of [false, true]) {
      const bookId = `${marker}-${preserveSource}`;
      await graph.executeWrite(`CREATE (g:Graph {graph_id:$bookId,test_work_marker:$marker}),
        (:Entity {graph_id:$bookId,test_work_marker:$marker}), (:FactChunk {graph_id:$bookId,test_work_marker:$marker}),
        (:Book {book_id:$bookId,test_work_marker:$marker}), (:SimEvent {graph_id:$bookId,test_work_marker:$marker}),
        (s:Genre {graph_id:$bookId,test_work_marker:$marker}), (other:Graph {graph_id:$other,test_work_marker:$marker})
        CREATE (s)-[:INTERACTED_WITH {graph_id:$bookId}]->(other)`, { bookId, marker, other: `${bookId}-other` });
      await graph.executeWrite(CREATED_WORK_GRAPH_DELETE, { bookId, preserveSource });
      const result = await graph.executeRead<{ label: string }>(`MATCH (n) WHERE n.test_work_marker=$marker
        AND (n.graph_id=$bookId OR n.book_id=$bookId) RETURN labels(n)[0] AS label ORDER BY label`, { marker, bookId });
      expect(result.map(row => row.label)).toEqual(preserveSource ? ["Entity", "FactChunk", "Genre", "Graph"] : ["Genre"]);
      const edges = await graph.executeRead(`MATCH ()-[r]->() WHERE r.graph_id=$bookId RETURN r`, { bookId });
      expect(edges).toHaveLength(preserveSource ? 1 : 0);
    }
  } finally { await graph.executeWrite("MATCH (n) WHERE n.test_work_marker=$marker DETACH DELETE n", { marker }); await graph.close(); }
}, 30_000);
