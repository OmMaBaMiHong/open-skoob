import { beforeEach, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { createHash } from "node:crypto";
const state = vi.hoisted(() => ({ loggedIn: true, handoffs: new Map<string, { token: string; userId: string; challenge: string }>() }));
vi.mock("./auth-context.js", () => ({ identityOf: async () => state.loggedIn ? { loggedIn: true, accessToken: "official-token", userId: "42" } : { loggedIn: false } }));
vi.mock("./oauth-handoff.js", () => ({
  frontendOrigins: () => ["https://skoob.example"],
  issueOAuthHandoff: async (identity: { token: string; userId: string }, challenge: string) => { const code = "x".repeat(43); state.handoffs.set(code, { ...identity, challenge }); return code; },
  consumeHandoff: async (code: string, verifier: string) => { const v = state.handoffs.get(code); if (!v || v.challenge !== createHash("sha256").update(verifier).digest("hex")) return null; state.handoffs.delete(code); return { token: v.token, userId: v.userId }; },
}));
import { registerSelfHostedLink } from "./self-hosted-link.js";
const app = new Hono(); registerSelfHostedLink(app);
const post = (path: string, body: unknown, origin = "https://skoob.example") => app.request(`https://skoob.example/api/v1/account/self-hosted/${path}`, { method: "POST", headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify(body) });
beforeEach(() => { state.loggedIn = true; state.handoffs.clear(); });
it("requires official origin, authenticated identity and explicit consent", async () => {
  const body = { challenge: "a".repeat(64), approved: true };
  expect((await post("authorize", body, "https://attacker.example")).status).toBe(403);
  expect((await post("authorize", { ...body, approved: false })).status).toBe(400);
  state.loggedIn = false; expect((await post("authorize", body)).status).toBe(401); expect(state.handoffs.size).toBe(0);
});
it("hands off only to the initiating verifier, once, without a token in the authorization reply", async () => {
  const verifier = "b".repeat(64); const challenge = createHash("sha256").update(verifier).digest("hex");
  const result = await (await post("authorize", { challenge, approved: true })).json();
  expect(result).toEqual({ code: "x".repeat(43), expiresIn: 60 });
  expect((await post("exchange", { code: result.code, verifier: "c".repeat(64) })).status).toBe(401);
  expect(await (await post("exchange", { code: result.code, verifier })).json()).toEqual({ token: "official-token", userId: "42" });
  expect((await post("exchange", { code: result.code, verifier })).status).toBe(401);
});
