import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { Client } from "pg";
import { claimDeconstructionExecution, isDeconstructionExecuting, withDeconstructionRequestLock } from "../db/deconstruction-execution.js";
import * as embedded from "../db/local-database.js";

it("only reports a stopped job after its real executor releases the cross-process lock", async () => {
  expect(new URL(process.env.SKOOB_DATABASE_URL!).searchParams.get("options")).toContain("search_path=");
  const slug = `general-lock-${randomUUID()}`;
  const executing = (await claimDeconstructionExecution(slug))!;
  try {
    expect(executing).not.toBeNull();
    expect(await isDeconstructionExecuting(slug)).toBe(true);
    expect(await claimDeconstructionExecution(slug)).toBeNull();
    expect(executing.signal.aborted).toBe(false);
  } finally { await executing.release(); }
  expect(await isDeconstructionExecuting(slug)).toBe(false);
  const resumed = (await claimDeconstructionExecution(slug))!;
  expect(resumed).not.toBeNull(); await resumed.release(); await resumed.release();
});

it("serializes the same request through separate PostgreSQL connections and releases after errors", async () => {
  const key = `request-${randomUUID()}`; let active = 0, peak = 0;
  const results = await Promise.all(Array.from({ length: 6 }, (_, i) => withDeconstructionRequestLock(key, undefined, async () => {
    active++; peak = Math.max(peak, active);
    try { await new Promise(resolve => setTimeout(resolve, 10)); return i; } finally { active--; }
  })));
  expect(results).toEqual([0, 1, 2, 3, 4, 5]); expect(peak).toBe(1);
  await expect(withDeconstructionRequestLock(key, undefined, async () => { throw new Error("expected"); })).rejects.toThrow("expected");
  expect(await withDeconstructionRequestLock(key, undefined, async () => "released")).toBe("released");
});

it("cancels a duplicate waiting for the PG lock without running or leaking its lease", async () => {
  const key = `request-${randomUUID()}`; const cancelled = new AbortController();
  let release!: () => void; let began!: () => void;
  const ready = new Promise<void>(resolve => { began = resolve; });
  const first = withDeconstructionRequestLock(key, undefined, async () => {
    began(); await new Promise<void>(resolve => { release = resolve; });
  });
  await ready;
  let called = false;
  const second = withDeconstructionRequestLock(key, cancelled.signal, async () => { called = true; });
  const rejected = expect(second).rejects.toThrow(/aborted|cancelled/);
  cancelled.abort(new Error("cancelled")); await rejected;
  release(); await first;
  expect(called).toBe(false);
  expect(await withDeconstructionRequestLock(key, undefined, async () => "released")).toBe("released");
});

it("reads PostgreSQL executor status without issuing an advisory lock acquisition or release", async () => {
  const slug=`read-status-${randomUUID()}`,statements:string[]=[];
  const original=Client.prototype.query;
  const spy=vi.spyOn(Client.prototype,"query").mockImplementation(function(this:Client,...args:unknown[]) {
    const first=args[0];statements.push(typeof first==="string"?first:String((first as {text?:string})?.text));
    return original.apply(this,args as never);
  } as never);
  try {
    expect(await isDeconstructionExecuting(slug)).toBe(false);
    expect(statements.some(sql=>/pg_(?:try_)?advisory_(?:xact_)?(?:lock|unlock)/u.test(sql))).toBe(false);
  } finally {spy.mockRestore();}
  const lease=await claimDeconstructionExecution(slug);expect(lease).not.toBeNull();
  try {expect(await isDeconstructionExecuting(slug)).toBe(true);} finally {await lease!.release();}
  expect(await isDeconstructionExecuting(slug)).toBe(false);
});

it("reads the embedded executor's existing lock registry without requesting another process lease", async () => {
  const before=process.env.SKOOB_DATABASE_EMBEDDED;process.env.SKOOB_DATABASE_EMBEDDED="1";
  const slug=`read-embedded-${randomUUID()}`,lease=embedded.processLease(`deconstruction:${slug}`)!;
  const spy=vi.spyOn(embedded,"processLease");
  try {
    expect(await isDeconstructionExecuting(slug)).toBe(true);await lease.release();
    expect(await isDeconstructionExecuting(slug)).toBe(false);expect(spy).not.toHaveBeenCalled();
  } finally {spy.mockRestore();await lease.release();if(before===undefined)delete process.env.SKOOB_DATABASE_EMBEDDED;else process.env.SKOOB_DATABASE_EMBEDDED=before;}
});
