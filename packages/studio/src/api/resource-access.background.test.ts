import { beforeEach, expect, it, vi } from "vitest";
import { queryStrict } from "@skoob/core/db";
import { canUseEntitlement } from "./template-resource-context.js";
import { assertAssetAccessForUser, assertAgentAccessForUser } from "./resource-access.js";
vi.mock("@skoob/core/db", async original => ({ ...await original<object>(), queryStrict: vi.fn() }));
vi.mock("./template-resource-context.js", () => ({ canUseEntitlement: vi.fn() }));
const row = { id: "42", slug: "mentor", creator_user_id: "author", visibility: "private", review_status: "pending", required_entitlement: null };
beforeEach(() => { vi.mocked(queryStrict).mockReset(); vi.mocked(canUseEntitlement).mockReset(); });
it("rejects a foreign private template and permits its author", async () => {
  vi.mocked(queryStrict).mockResolvedValue([row]);
  await expect(assertAssetAccessForUser("agent", "42", "reader")).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND" });
  await expect(assertAssetAccessForUser("agent", "42", "author")).resolves.toBeUndefined();
  expect(vi.mocked(queryStrict).mock.calls[0]![0]).toContain("id=$2");
});
it("requires approval and current entitlement before reading public content", async () => {
  vi.mocked(queryStrict).mockResolvedValue([{ ...row, visibility: "public" }]);
  await expect(assertAssetAccessForUser("agent", "mentor", "reader")).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND" });
  vi.mocked(queryStrict).mockResolvedValue([{ ...row, visibility: "public", review_status: "approved", required_entitlement: "templates.read" }]);
  vi.mocked(canUseEntitlement).mockResolvedValue(false);
  await expect(assertAssetAccessForUser("agent", "mentor", "reader")).rejects.toMatchObject({ code: "CAPABILITY_FORBIDDEN" });
  vi.mocked(canUseEntitlement).mockResolvedValue(true);
  await expect(assertAssetAccessForUser("agent", "mentor", "reader")).resolves.toBeUndefined();
});

it("preserves the original private roster-agent owner boundary for durable book tools", async () => {
  vi.mocked(queryStrict).mockResolvedValue([{ owner_user_id: "author", origin: "user" }]);
  await expect(assertAgentAccessForUser("original-roster-uid", "author")).resolves.toBeUndefined();
  await expect(assertAgentAccessForUser("original-roster-uid", "reader")).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND" });
});
