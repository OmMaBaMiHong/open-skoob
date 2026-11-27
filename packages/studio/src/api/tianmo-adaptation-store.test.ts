import { expect,it,vi,beforeEach } from "vitest";
const mocks=vi.hoisted(()=>({query:vi.fn()}));
vi.mock("@skoob/core/db",()=>({queryStrict:mocks.query}));
import { claimAdaptationRun,completeAdaptationRun } from "./tianmo-adaptation-store.js";
beforeEach(()=>vi.clearAllMocks());
it("returns completed results without claiming or rerunning a rejected item",async()=>{
  mocks.query.mockResolvedValueOnce([]).mockResolvedValueOnce([{state:"completed",result:{status:"not_suitable"}}]);
  const r=await claimAdaptationRun("key","user:alice",{},"v1");
  expect(r).toMatchObject({kind:"cached",result:{status:"not_suitable"}});
  expect(mocks.query.mock.calls[0]![0]).toContain("lease_until");
  expect(mocks.query.mock.calls[1]![1]).toEqual(["key","user:alice"]);
});
it("reports another worker ownership instead of starting a duplicate",async()=>{
  mocks.query.mockResolvedValueOnce([]).mockResolvedValueOnce([{state:"running",result:null}]);
  expect(await claimAdaptationRun("key","public",{},"v1")).toMatchObject({kind:"busy"});
});
it("requires the current lease token when completing a run",async()=>{
  mocks.query.mockResolvedValueOnce([]);
  await expect(completeAdaptationRun("key","owner-token",{} as never)).rejects.toThrow("所有权");
  expect(mocks.query.mock.calls[0]![1]).toEqual(["key","owner-token","{}"]);
});
it("reports exhausted after the final running attempt loses its lease",async()=>{
  mocks.query.mockResolvedValueOnce([]).mockResolvedValueOnce([{state:"running",result:null,attempts:3,leaseExpired:true}]);
  expect(await claimAdaptationRun("key","public",{},"v1")).toMatchObject({kind:"exhausted"});
});
