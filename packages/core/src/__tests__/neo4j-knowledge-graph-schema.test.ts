import { expect, it, vi } from "vitest";

const { run, close } = vi.hoisted(() => ({ run: vi.fn(async (_statement: string) => undefined), close: vi.fn(async () => undefined) }));
vi.mock("neo4j-driver", () => ({ default: { auth: { basic: vi.fn() }, driver: vi.fn(() => ({ session: () => ({ run, close }), close })) } }));
import { Neo4jKnowledgeGraphStore } from "../knowledge-graph/neo4j-store.js";

it("creates book-scope indexes for legacy entities and actual agent_uid writes", async () => {
  const store = new Neo4jKnowledgeGraphStore({ uri: "bolt://test", username: "test", password: "test" });
  await store.initializeSchema();
  const statements = run.mock.calls.map(([statement]) => statement);
  expect(statements).toContain("CREATE RANGE INDEX entity_graph_id IF NOT EXISTS FOR (n:Entity) ON (n.graph_id)");
  expect(statements).toContain("CREATE RANGE INDEX entity_graph_agent_uid IF NOT EXISTS FOR (n:Entity) ON (n.graph_id, n.agent_uid)");
  expect(statements).toContain("CREATE RANGE INDEX graph_legacy_id IF NOT EXISTS FOR (g:Graph) ON (g.id)");
  expect(statements.filter(statement => statement.includes("agent_uid")).every(statement => !statement.includes("UNIQUE"))).toBe(true);
  await store.close();
});
