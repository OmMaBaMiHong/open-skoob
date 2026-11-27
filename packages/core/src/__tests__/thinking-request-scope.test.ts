import { AsyncLocalStorage } from "node:async_hooks";
import { expect, it } from "vitest";
import { requestThinkingOverride, resolveThinkingEnabled, withRequestThinkingOverride } from "../llm/thinking-policy.js";

it("reads the latest applied General message at the next request boundary", async () => {
  let current: { thinking: boolean } = { thinking: true };
  await withRequestThinkingOverride(() => current.thinking, async () => {
    expect(requestThinkingOverride()).toBe(true);
    current = { thinking: false };
    await Promise.resolve();
    expect(resolveThinkingEnabled({})).toBe(false);
    current = { thinking: true };
    expect(resolveThinkingEnabled({})).toBe(true);
  });
});

it("can freeze the current choice for an existing asynchronous child handoff", async () => {
  let current = false;
  await withRequestThinkingOverride(() => current, async () => {
    const child = withRequestThinkingOverride(requestThinkingOverride(), () => AsyncLocalStorage.snapshot());
    current = true;
    expect(requestThinkingOverride()).toBe(true);
    expect(child(() => requestThinkingOverride())).toBe(false);
  });
});
