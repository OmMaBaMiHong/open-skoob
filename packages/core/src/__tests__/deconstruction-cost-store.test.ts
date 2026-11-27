import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { closePool } from "../db/pool.js";
import {
  createCostRun,
  costRecorder,
  costRunDetail,
  importCostReceipts,
  manageCostCall,
  getCostCall,
} from "../db/deconstruction-cost-store.js";
afterAll(closePool);
describe("deconstruction cost ledger (real PostgreSQL)", () => {
  it("keeps pending cost unknown, imports exact decimals once, and audits void/restore without losing receipts", async () => {
    const runId = await createCostRun({
      slug: `cost-${randomUUID()}`,
      title: "test",
      ownerUserId: "261",
      sourceRevision: "r1",
      chapterCount: 2,
      wordCount: 1200,
      workflowId: "w1",
    });
    const id = randomUUID();
    const gatewayId = `client:${randomUUID()}`;
    await costRecorder.start({
      id,
      runId,
      stage: "chaptering",
      substep: "batch",
      logicalCallId: randomUUID(),
      service: "custom",
      model: "deepseek-flash",
    });
    await costRecorder.gateway(id, gatewayId);
    await costRecorder.finish(id, {
      status: "succeeded",
      durationMs: 100,
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
    });
    let detail = await costRunDetail(runId);
    expect(detail?.stages[0]).toMatchObject({
      pending: 1,
      actualUsd: null,
      estimatedUsd: null,
    });
    const receipt = {
      callId: id,
      gateway: "sub2api",
      externalId: randomUUID(),
      requestId: gatewayId,
      ownerUserId: "261",
      model: "deepseek-flash",
      totalUsd: "0.000000000002",
      actualUsd: "0.000000000001",
    };
    await expect(
      importCostReceipts([{ ...receipt, ownerUserId: "273" }], "admin", "核对"),
    ).rejects.toThrow("不匹配");
    await importCostReceipts([receipt], "admin", "核对");
    await importCostReceipts([receipt], "admin", "重复导入");
    detail = await costRunDetail(runId);
    expect(detail?.stages[0]).toMatchObject({
      pending: 0,
      actualUsd: "0.000000000001",
    });
    await expect(
      importCostReceipts([{ ...receipt, actualUsd: "100" }], "admin", "冲突"),
    ).rejects.toThrow("冲突");
    await manageCostCall(
      id,
      { action: "void", reason: "重复业务归属" },
      "admin",
    );
    expect((await costRunDetail(runId))?.stages[0]).toMatchObject({
      calls: 0,
      voided: 1,
      actualUsd: null,
    });
    await manageCostCall(
      id,
      { action: "restore", reason: "核实有效" },
      "admin",
    );
    await manageCostCall(
      id,
      { action: "note", reason: "补充说明", note: "复核完毕" },
      "admin",
    );
    const row = await getCostCall(id);
    expect(row?.call.note).toBe("复核完毕");
    expect(row?.receipt.actual_usd).toBe("0.000000000001");
    expect(row?.audit).toHaveLength(4);
    const secondRun = await createCostRun({
      slug: detail!.run.slug,
      title: "test",
      ownerUserId: "261",
      sourceRevision: "r1",
      chapterCount: 2,
      wordCount: 1200,
      workflowId: "w2",
    });
    const nextId = randomUUID();
    await costRecorder.start({
      id: nextId,
      runId: secondRun,
      stage: "profiling",
      substep: "",
      logicalCallId: randomUUID(),
      service: "custom",
      model: "deepseek-flash",
    });
    const secondDetail = await costRunDetail(secondRun);
    expect(secondDetail?.bookTotals).toMatchObject({
      actualUsd: "0.000000000001",
      pending: 1,
    });
    expect(secondDetail?.bookRunCount).toBe(2);
  });
  it("rolls back the whole receipt batch on an unmatched request", async () => {
    const runId = await createCostRun({
      slug: "atomic",
      title: "atomic",
      ownerUserId: "261",
      sourceRevision: "r",
      chapterCount: 0,
      wordCount: 0,
      workflowId: "",
    });
    const id = randomUUID();
    const requestId = `client:${randomUUID()}`;
    await costRecorder.start({
      id,
      runId,
      stage: "extracting",
      substep: "",
      logicalCallId: randomUUID(),
      service: "custom",
      model: "m",
    });
    await costRecorder.gateway(id, requestId);
    const receipt = {
      callId: id,
      gateway: "g",
      externalId: randomUUID(),
      requestId,
      ownerUserId: "261",
      model: "m",
      totalUsd: "1",
      actualUsd: "0.5",
    };
    await expect(
      importCostReceipts(
        [
          receipt,
          { ...receipt, callId: randomUUID(), externalId: randomUUID() },
        ],
        "admin",
        "batch",
      ),
    ).rejects.toThrow();
    expect((await getCostCall(id))?.receipt).toBeNull();
  });
});
