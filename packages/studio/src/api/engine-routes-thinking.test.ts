import { expect, it, vi } from "vitest";
import { requestThinkingOverride } from "@skoob/core";
vi.mock("./deconstruction-access.js", async original => ({ ...await original<typeof import("./deconstruction-access.js")>(), deconstructionMutationGate: async (_c: unknown, next: () => unknown) => next() }));
vi.mock("./auth-context.js", async original => ({ ...await original<typeof import("./auth-context.js")>(), identityOf: async () => ({ userId: "owner" }) }));
vi.mock("@xenova/transformers", () => ({}));
import { createEngineRoutes } from "./engine-routes.js";

it.each([false, true])("accepts and forwards REST thinking=%s on continue, profiles and repair", async thinking => {
  const calls: unknown[] = [];
  const runtime = { resumeDeconstruction: async (_slug: string, scope: unknown) => { calls.push({ scope, thinking: requestThinkingOverride() }); return true; },
    repairDeconstructionChapters: async (_slug: string, scope: unknown) => { calls.push({ scope, thinking: requestThinkingOverride() }); return { started: true }; } };
  const app = createEngineRoutes({ projectRoot: "/tmp", tianwangRuntime: runtime } as never);
  for (const [action, extra] of [["resume", {}], ["resume", { replayProfiles: true }], ["repair-chapters", {}]] as const) {
    const result = await app.request(`/api/v1/deconstructions/source/${action}`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ service: "fixture", model: "fixture", thinking, ...extra }) });
    expect(result.status, await result.text()).toBeLessThan(300);
  }
  expect(calls).toHaveLength(3);
  for (const call of calls) expect(call).toMatchObject({ scope: { thinking }, thinking });
});
