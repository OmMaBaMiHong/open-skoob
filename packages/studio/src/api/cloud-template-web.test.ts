import { expect, it, vi } from "vitest";
import { apiUrl } from "../../../web/src/lib/api-origin.js";

it("keeps cloud cover URLs on their own origin", () => {
  expect(apiUrl("https://skoob.cc/api/v1/covers/file/asset/1493")).toBe("https://skoob.cc/api/v1/covers/file/asset/1493");
  expect(apiUrl("/api/v1/books")).toMatch(/\/api\/v1\/books$/);
});

vi.mock("../../../web/src/lib/general-agent-api.js", () => ({
  fetchGeneralSnapshot: async () => ({ messages: [{ messageId: "message", parts: [], selectedSkillAssetIds: [],
    capabilityRefs: [{ kind: "cloud-template", id: "cloud:book" }], model: { model: "chosen", service: "own" }, creationStrategy: "fast" }], attachments: [] }),
  fetchGeneralOriginal: vi.fn(), fetchGeneralSkills: async () => [],
}));

it("preserves the cloud book reference when navigating into the creation workbench", async () => {
  const { creationNavigationState } = await import("../../../web/src/lib/agent-navigation.js");
  const state = await creationNavigationState("session", { kind: "creation", messageId: "message", mode: "guided", instruction: "根据选定书籍创作" });
  expect(state.initialInput.summoned.caps).toContainEqual({ ref: { kind: "cloud-template", id: "cloud:book" }, label: "cloud:book" });
});
