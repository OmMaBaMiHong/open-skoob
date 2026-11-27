import { beforeEach, expect, it, vi } from "vitest";
import { createTianyanRoutes } from "./tianyan-routes.js";
const fixture = vi.hoisted(() => ({ user: "alice" as string | null, recommend: vi.fn() }));
vi.mock("./auth-context.js", async original => ({ ...await original<object>(), identityOf: async () => ({userId: fixture.user}) }));
vi.mock("./general-agent/novel-reference-recommendations.js", () => ({ recommendNovelReferences: fixture.recommend }));
const graph={executeRead:vi.fn()}, getEngine=vi.fn(async()=>{throw new Error("must not load model engine");});
const app=()=>createTianyanRoutes({getEngine:getEngine as never,getNeo4j:async()=>graph as never,runsRoot:"/tmp/references"});
beforeEach(()=>{fixture.user="alice";fixture.recommend.mockReset().mockResolvedValue({sources:[{graphId:"own-graph"}]});getEngine.mockClear();});
it("queries the same recommendation service using server identity, never a requested owner",async()=>{
  const a=app();
  for(const user of ["alice","bob"]){fixture.user=user;const response=await a.request("/api/v1/knowledge-graph/novel-references?ownerId=other");
    expect(response.status).toBe(200);expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({sources:[{graphId:"own-graph"}]});
    const [owner,getGraph]=fixture.recommend.mock.calls.at(-1)!;expect(owner).toBe(user);expect(await getGraph()).toBe(graph);
  }
  expect(getEngine).not.toHaveBeenCalled();
});
it("uses the existing login boundary and distinguishes query failure from an empty list",async()=>{
  fixture.user=null;expect((await app().request("/api/v1/knowledge-graph/novel-references")).status).toBe(401);expect(fixture.recommend).not.toHaveBeenCalled();
  fixture.user="alice";fixture.recommend.mockRejectedValueOnce(new Error("offline"));
  const response=await app().request("/api/v1/knowledge-graph/novel-references");expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({error:{code:"GRAPH_UNAVAILABLE"}});
});
