import type { Hono } from "hono";
import { identityOf } from "./auth-context.js";
import { frontendOrigins, issueOAuthHandoff, consumeHandoff } from "./oauth-handoff.js";

/** The official server retains the OAuth client secret. A self-hosted instance
 * receives an account credential only after explicit consent and proof of the
 * verifier it generated. The one-time code contains no bearer token. */
export function registerSelfHostedLink(app: Hono): void {
  app.post("/api/v1/account/self-hosted/authorize", async c => {
    c.header("Cache-Control", "no-store");
    const origin = c.req.header("Origin");
    if (!origin || !frontendOrigins(c.req.url).includes(origin)) return c.json({ error: "INVALID_ORIGIN" }, 403);
    const identity = await identityOf(c);
    if (!identity.loggedIn || !identity.accessToken || !identity.userId) return c.json({ error: "LOGIN_REQUIRED" }, 401);
    const body = await c.req.json<{ challenge?: string; approved?: boolean }>().catch(() => ({} as { challenge?: string; approved?: boolean }));
    if (body.approved !== true || !/^[a-f0-9]{64}$/.test(body.challenge ?? "")) return c.json({ error: "INVALID_CONSENT" }, 400);
    const code = await issueOAuthHandoff({ token: identity.accessToken, userId: identity.userId }, body.challenge!);
    return c.json({ code, expiresIn: 60 });
  });
  app.post("/api/v1/account/self-hosted/exchange", async c => {
    c.header("Cache-Control", "no-store");
    const body = await c.req.json<{ code?: string; verifier?: string }>().catch(() => ({} as { code?: string; verifier?: string }));
    if (!/^[A-Za-z0-9_-]{43}$/.test(body.code ?? "") || !/^[a-f0-9]{64}$/.test(body.verifier ?? "")) return c.json({ error: "INVALID_HANDOFF" }, 400);
    const identity = await consumeHandoff(body.code!, body.verifier!);
    if (!identity) return c.json({ error: "HANDOFF_EXPIRED", message: "授权交接已过期或已使用，请重新授权。" }, 401);
    return c.json(identity);
  });
}
