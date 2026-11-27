import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import {
  listCostRuns,
  costRunDetail,
  listCostCalls,
  getCostCall,
  manageCostCall,
  importCostReceipts,
  CostReceiptSchema,
  CostManagementSchema,
  CostLedgerError,
} from "@skoob/core/db";
import { platformAdminOnly, adminActorOf } from "./auth-context.js";
const pageSchema = z.object({
  q: z.string().max(200).default(""),
  limit: z.coerce.number().int().min(1).max(100).default(30),
  offset: z.coerce.number().int().min(0).max(1000000).default(0),
});
const callPageSchema = pageSchema.extend({
  stage: z.string().max(100).default(""),
  state: z.enum(["", "pending", "confirmed", "failed", "voided"]).default(""),
});
const receiptSchema = z
  .object({
    rows: z.array(CostReceiptSchema).min(1).max(500),
    reason: z.string().trim().min(1).max(500),
  })
  .strict();
const id = (c: Context) => z.string().uuid().parse(c.req.param("id"));
async function body(c: Context): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    return null;
  }
}
export function registerAdminCostRoutes(app: Hono): void {
  const routes = new Hono();
  routes.use("*", platformAdminOnly);
  routes.use("*", bodyLimit({ maxSize: 512 * 1024 }));
  routes.onError((error, c) => {
    if (error instanceof z.ZodError)
      return c.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: error.issues
              .map((i) => `${i.path.join(".")}: ${i.message}`)
              .join("；"),
          },
        },
        400,
      );
    if (error instanceof CostLedgerError)
      return c.json(
        { error: { code: "COST_CONFLICT", message: error.message } },
        error.status,
      );
    if ("code" in error && error.code === "23505")
      return c.json(
        {
          error: {
            code: "COST_CONFLICT",
            message: "账单重复或冲突，未覆盖原记录。",
          },
        },
        409,
      );
    console.warn("[cost-ledger] admin request failed");
    return c.json(
      {
        error: {
          code: "COST_UNAVAILABLE",
          message: "费用台账暂不可用，请稍后重试。",
        },
      },
      503,
    );
  });
  routes.get("/runs", async (c) => {
    const p = pageSchema.parse(c.req.query());
    return c.json(await listCostRuns(p.q, p.limit, p.offset));
  });
  routes.get("/runs/:id", async (c) => {
    const detail = await costRunDetail(id(c));
    return detail
      ? c.json(detail)
      : c.json({ error: { message: "拆书费用记录不存在。" } }, 404);
  });
  routes.get("/runs/:id/calls", async (c) =>
    c.json(await listCostCalls(id(c), callPageSchema.parse(c.req.query()))),
  );
  routes.get("/calls/:id", async (c) => {
    const detail = await getCostCall(id(c));
    return detail
      ? c.json(detail)
      : c.json({ error: { message: "调用不存在。" } }, 404);
  });
  routes.patch("/calls/:id", async (c) => {
    const callId = id(c);
    const input = CostManagementSchema.parse(await body(c));
    const actor = await adminActorOf(c);
    if (!actor)
      return c.json(
        { error: { message: "无法确认操作员身份，未修改。" } },
        403,
      );
    return c.json({
      ok: true,
      value: await manageCostCall(callId, input, actor),
    });
  });
  routes.post("/receipts", async (c) => {
    const input = receiptSchema.parse(await body(c));
    const actor = await adminActorOf(c);
    if (!actor)
      return c.json(
        { error: { message: "无法确认操作员身份，未导入。" } },
        403,
      );
    return c.json(await importCostReceipts(input.rows, actor, input.reason));
  });
  app.route("/api/v1/admin/deconstruction-costs", routes);
}
