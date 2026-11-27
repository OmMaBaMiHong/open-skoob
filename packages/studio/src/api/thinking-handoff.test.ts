import { expect, it } from "vitest";
import { requestThinkingOverride, withRequestThinkingOverride } from "@skoob/core";
import { DelegationService } from "./agent-delegation/service.js";

it("freezes a delegated child's thinking choice before the parent's next message changes it", async () => {
  const service = Object.create(DelegationService.prototype);
  service.start = async () => ({ thinking: requestThinkingOverride() });
  let current = false;
  await withRequestThinkingOverride(() => current, async () => {
    const port = service.bind({ model: { id: "fixture" }, tools: [] } as never);
    current = true;
    expect(requestThinkingOverride()).toBe(true);
    expect(await port.start({} as never)).toEqual({ thinking: false });
  });
});
