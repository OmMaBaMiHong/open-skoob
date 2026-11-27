import { expect, it } from "vitest";
import { createAnalysisCheckpointStore } from "./deconstruction-analysis-store.js";

it("replays complete responses across instances without sharing book/version scope", async () => {
  const saved = new Map<string,string>();
  const graph = {
    async executeRead(_q: string, p: Record<string,any>) { return saved.has(p.id) ? [{ payload: saved.get(p.id) }] : []; },
    async executeWrite(_q: string, p: Record<string,any>) { saved.set(p.id,p.payload); },
  };
  const a = createAnalysisCheckpointStore(graph as never,"book-a","rev-1","relations");
  const response = { relations: Array.from({length:25},(_,i)=>({source:"甲",target:`角色${i}`,kind:"新关系"})) };
  await a.write("batch-1",response);
  expect(await createAnalysisCheckpointStore(graph as never,"book-a","rev-1","relations").read("batch-1")).toEqual(response);
  expect(await createAnalysisCheckpointStore(graph as never,"book-b","rev-1","relations").read("batch-1")).toBeUndefined();
  expect(await createAnalysisCheckpointStore(graph as never,"book-a","rev-2","relations").read("batch-1")).toBeUndefined();
});

it("propagates persistence failures rather than claiming a checkpoint exists", async () => {
  const store=createAnalysisCheckpointStore({ executeRead:async()=>[], executeWrite:async()=>{throw Error("disk full");} } as never,"book","rev");
  await expect(store.write("k",{value:"valid"})).rejects.toThrow("disk full");
});
