import { afterEach, expect, it, vi } from "vitest";
import { installCredentialResolver } from "./credential-adapter.js";
import { resolveUserServiceBaseUrl, setCredentialResolver } from "@skoob/core";

const state = vi.hoisted(() => ({ userId: "alice" as string | null }));
vi.mock("./auth-context.js", () => ({ currentIdentity: () => ({ userId: state.userId }) }));
vi.mock("@skoob/core/db", () => ({
  resolveApiKey: vi.fn(), readUserModelConfig: vi.fn(), resolveAllApiKeys: vi.fn(),
  putUserCredential: vi.fn(), revokeUserCredential: vi.fn(),
  listUserCredentials: vi.fn(async (id: string) => [{ serviceKey: "custom:images", baseUrl: `https://${id}.example/v1` }]),
}));
afterEach(() => setCredentialResolver(null));
it("生图端点按当前用户读取；匿名和其他服务不借用地址", async () => {
  installCredentialResolver(); state.userId = "alice";
  expect(await resolveUserServiceBaseUrl("custom:images")).toBe("https://alice.example/v1");
  state.userId = "bob";
  expect(await resolveUserServiceBaseUrl("custom:images")).toBe("https://bob.example/v1");
  expect(await resolveUserServiceBaseUrl("custom:other")).toBeNull();
  state.userId = null;
  expect(await resolveUserServiceBaseUrl("custom:images")).toBeNull();
});
