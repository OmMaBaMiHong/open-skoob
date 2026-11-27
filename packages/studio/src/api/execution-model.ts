import { withRequestThinkingOverride, type PersistedWorkflowEvent } from "@skoob/core";
import { AsyncLocalStorage } from "node:async_hooks";
import type { MiddlewareHandler } from "hono";
import { identityOf } from "./auth-context.js";

/** Execution-local override. Never persisted as a user default or book setting. */
export interface ExecutionModel { readonly service: string; readonly model: string }
const selections = new AsyncLocalStorage<{ owner: string | null; selection: ExecutionModel }>();
export function executionModel(owner: string | null | undefined): ExecutionModel | undefined {
  const current = selections.getStore();
  return current?.owner === owner ? current?.selection : undefined;
}
export function withExecutionModel<T>(owner: string | null, selection: ExecutionModel, run: () => T): T {
  return selections.run({ owner, selection }, run);
}

/** Recover the explicit selection of the interrupted attempt. New author actions choose their own model. */
export function interruptedExecutionModel(events: readonly Pick<PersistedWorkflowEvent, "type" | "data">[]): (ExecutionModel & { ownerId: string }) | undefined {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]!;
    if (event.type === "step.confirmed" || event.type === "step.rejected" || event.type === "step.revised"
      || (event.type === "workflow.resumed" && event.data.source === "user")) return;
    if (event.type !== "step.started") continue;
    const selection = event.data.executionModel as Partial<ExecutionModel & { ownerId: string }> | undefined;
    if (typeof selection?.ownerId === "string" && selection.ownerId && typeof selection.service === "string" && selection.service
      && typeof selection.model === "string" && selection.model) {
      return { ownerId: selection.ownerId, service: selection.service, model: selection.model };
    }
    return;
  }
}

/** Bind a new execution to the request's choice, never to a saved task's model. */
export const executionModelRequest: MiddlewareHandler = async (c, next) => {
  if (c.req.method !== "POST") return next();
  const parsed = c.req.header("Content-Type")?.includes("multipart/form-data")
    ? await c.req.formData().then(form => ({ service: form.get("service") ?? undefined, model: form.get("model") ?? undefined, thinking: form.has("thinking") ? form.get("thinking") === "true" : undefined }))
    : await c.req.raw.clone().json().catch(() => ({}));
  const body = parsed && typeof parsed === "object" ? parsed as { service?: unknown; model?: unknown; thinking?: unknown } : {};
  const execute = () => typeof body.thinking === "boolean" ? withRequestThinkingOverride(body.thinking, next) : next();
  if (body.service === undefined && body.model === undefined) return execute();
  if (typeof body.service !== "string" || !body.service.trim() || typeof body.model !== "string" || !body.model.trim()) {
    return c.json({ error: "请选择完整的模型服务和模型。", code: "MODEL_SELECTION_MISSING" }, 400);
  }
  const { userId } = await identityOf(c);
  if (!userId) return c.json({ error: "请先登录", code: "LOGIN_REQUIRED" }, 401);
  return withExecutionModel(userId, { service: body.service, model: body.model }, execute);
};
