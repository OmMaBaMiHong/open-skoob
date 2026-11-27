import { beforeEach, expect, it, vi } from "vitest";
import { createMemoryDecisionPort } from "./memory-decision-port.js";
const ports = vi.hoisted(() => ({ resolve: vi.fn(), chat: vi.fn(), insert: vi.fn() }));
vi.mock("./user-llm.js", () => ({ resolveCurrentUserLLM: ports.resolve }));
vi.mock("./auth-context.js", () => ({ currentIdentity: () => ({ userId: "fixture-user" }), runAsUser: (_user: string, run: () => unknown) => run() }));
vi.mock("@skoob/core/db", () => ({ insertLlmCallLog: ports.insert }));
vi.mock("@skoob/core", async original => ({ ...await original<typeof import("@skoob/core")>(), chatCompletion: ports.chat }));
beforeEach(() => { vi.clearAllMocks(); ports.insert.mockResolvedValue(undefined); });
it("a missing model is diagnosed without inventing a physical model call", async () => {
  ports.resolve.mockResolvedValue(null);
  expect(await createMemoryDecisionPort({ projectRoot: "/fixture", allowPlatformFallback: false }).evaluate("consistency", {} as never, [])).toBeNull();
  expect(ports.chat).not.toHaveBeenCalled();
  expect(ports.insert).not.toHaveBeenCalled();
});
it("invalid decision output does not append a second physical row after the provider call", async () => {
  ports.resolve.mockResolvedValue({ client: {}, service: "s", model: "m" });
  ports.chat.mockResolvedValue({ content: "not-json", usage: { totalTokens: 2 } });
  expect(await createMemoryDecisionPort({ projectRoot: "/fixture" }).evaluate("consistency", {} as never, [])).toBeNull();
  expect(ports.chat).toHaveBeenCalledOnce();
  expect(ports.insert).not.toHaveBeenCalled();
});
