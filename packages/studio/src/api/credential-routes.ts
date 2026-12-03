/**
 * 「模型与密钥」——每个用户自己的那份。
 *
 * 三条路径，按优先级：
 *   已有的    授权登录后直接拉中转站里他自己的 key（GET /keys/gateway）——
 *             大多数人不需要新建，他在中转站早就有 key 了。
 *   BYOK      填任何一把 key（我们中转站的、或别家的）。
 *   代开      他一把都没有时，会员可以让我们替他建一把。
 *
 * ── 明文只进不出 ──
 *
 * 所有读接口只回后四位。没有任何接口能把 key 读回来，用户自己也不行——
 * 忘了就删了重填。少一个「查看完整 key」的入口，就少一条泄露路径。
 */
import type { Hono, Context } from "hono";
import {
  putUserCredential, listUserCredentials, revokeUserCredential,
  readUserModelConfig, hasSecretKey,
  type ServiceEntry,
} from "@skoob/core/db";
import { identityOf } from "./auth-context.js";
import { saveModelConfigChecked, ModelRouteRejected, type ModelProbe } from "./model-config-write.js";
import { issuePlatformKey, revokePlatformKey, listGatewayKeys } from "./sub2api-keys.js";
import { ApiError } from "./errors.js";
import { readGateSummary } from "./gateway-sync.js";
import { clearUserModelListCache } from "./llm/model-resolver.js";

/** 服务商 key 的形状：`deepseek` / `gaotk` / `custom:我的中转站`。 */
const SERVICE_KEY_RE = /^[A-Za-z0-9_.:-][A-Za-z0-9_.: -]{0,63}$/u;

/** 候选 Key 只在服务端按当前用户权限解析，预览不写入凭证。 */
export async function resolveSelectedGatewayKey(c: Context, keyId: string, sub2apiUrl: string) {
  const { userId, accessToken } = await identityOf(c);
  if (!userId || !accessToken) throw new ApiError(401, "LOGIN_REQUIRED", "请先登录。");
  if (typeof keyId !== "string" || !keyId.trim()) throw new ApiError(400, "INVALID_KEY", "请选择要使用的 Key。");
  const key = (await listGatewayKeys({ sub2apiUrl, accessToken })).find(key => key.id === keyId);
  if (!key) throw new ApiError(404, "KEY_NOT_FOUND", "中转站里没有这把 Key，请刷新后重新选择。");
  if (key.status !== "active" || (key.expiresAt && !(Date.parse(key.expiresAt) > Date.now()))) {
    throw new ApiError(400, "KEY_UNAVAILABLE", "所选 Key 已停用或过期，请重新选择。");
  }
  return key;
}

export interface CredentialRouteDeps {
  /** 中转站地址。与 user-routes 同一个来源，由 server 传进来避免两处解析。 */
  readonly sub2apiUrl: () => Promise<string>;
  /** 这个请求的发起人是不是会员。平台代开只对会员开放。 */
  readonly isMember: (c: Context) => Promise<boolean>;
  /**
   * 探某家服务商有哪些模型 —— 保存模型配置时用它校验。
   *
   * 由 server 注入（那边有列表接口填好的缓存）。必传：可选参数会静默回落到
   * 实时 /models，那是最长十秒的卡顿。确实查不到就传 NO_MODEL_PROBE。
   */
  readonly modelProbe: ModelProbe;
}

export function registerCredentialRoutes(app: Hono, deps: CredentialRouteDeps): void {
  /** 认人 + 拒绝匿名。所有凭证接口都要过这道。 */
  const requireUser = async (c: Context): Promise<{ userId: string; accessToken: string } | null> => {
    const { userId, accessToken } = await identityOf(c);
    return userId && accessToken ? { userId, accessToken } : null;
  };

  app.get("/api/v1/account/credentials", async (c) => {
    const me = await requireUser(c);
    if (!me) return c.json({ error: "LOGIN_REQUIRED", message: "请先登录。" }, 401);
    const credentials = await listUserCredentials(me.userId);
    return c.json({
      credentials,
      // 没配密钥时前端要能解释「为什么保存不了」，而不是显示一个失败的保存按钮。
      encryptionReady: hasSecretKey(),
    });
  });

  /** BYOK：填自己的 key。同一服务商已有在用的 key 时替换。 */
  app.put("/api/v1/account/credentials/:service", async (c) => {
    const me = await requireUser(c);
    if (!me) return c.json({ error: "LOGIN_REQUIRED", message: "请先登录。" }, 401);
    if (!hasSecretKey()) {
      return c.json({
        error: "ENCRYPTION_UNAVAILABLE",
        message: "服务端未配置 SKOOB_SECRET_KEY，拒绝以明文保存 API key。",
      }, 503);
    }

    const serviceKey = decodeURIComponent(c.req.param("service") ?? "").trim();
    if (!SERVICE_KEY_RE.test(serviceKey)) {
      return c.json({ error: "INVALID_SERVICE", message: "服务商标识不合法。" }, 400);
    }
    const body = (await c.req.json().catch(() => null)) as {
      apiKey?: string; label?: string; baseUrl?: string;
    } | null;
    const apiKey = body?.apiKey?.trim();
    if (!apiKey) return c.json({ error: "INVALID_KEY", message: "请提供 API Key。" }, 400);

    try {
      const credential = await putUserCredential({
        userId: me.userId, serviceKey, apiKey,
        label: body?.label?.trim() ?? "",
        baseUrl: body?.baseUrl?.trim() ?? "",
        source: "byok",
      });
      clearUserModelListCache(me.userId, serviceKey);
      return c.json({ ok: true, credential });
    } catch (error) {
      return c.json({
        error: "SAVE_FAILED",
        message: error instanceof Error ? error.message : String(error),
      }, 500);
    }
  });

  /**
   * 会员权益：在中转站替他开一把 key。
   *
   * 顺序是「先开、再落库」：落库失败还能靠 upstreamId 回滚上游；反过来
   * 先落库再开，中间失败就会留下一条指向不存在的 key 的记录。
   */
  app.post("/api/v1/account/credentials/issue", async (c) => {
    const me = await requireUser(c);
    if (!me) return c.json({ error: "LOGIN_REQUIRED", message: "请先登录。" }, 401);
    if (!(await deps.isMember(c))) {
      return c.json({
        error: "MEMBER_ONLY",
        message: "平台代开 API Key 是套餐会员权益。你也可以直接填写自己的 Key。",
      }, 403);
    }
    if (!hasSecretKey()) {
      return c.json({
        error: "ENCRYPTION_UNAVAILABLE",
        message: "服务端未配置 SKOOB_SECRET_KEY，拒绝以明文保存 API key。",
      }, 503);
    }

    const body = (await c.req.json().catch(() => null)) as {
      serviceKey?: string; name?: string; baseUrl?: string;
    } | null;
    const serviceKey = body?.serviceKey?.trim() || "gaotk";
    if (!SERVICE_KEY_RE.test(serviceKey)) {
      return c.json({ error: "INVALID_SERVICE", message: "服务商标识不合法。" }, 400);
    }
    const name = body?.name?.trim() || `焚决 · ${new Date().toISOString().slice(0, 10)}`;
    const sub2apiUrl = await deps.sub2apiUrl();

    let issued;
    try {
      issued = await issuePlatformKey({ sub2apiUrl, accessToken: me.accessToken, name });
    } catch (error) {
      return c.json({
        error: "ISSUE_FAILED",
        message: error instanceof Error ? error.message : String(error),
      }, 502);
    }

    try {
      const credential = await putUserCredential({
        userId: me.userId, serviceKey, apiKey: issued.apiKey,
        label: issued.name, baseUrl: body?.baseUrl?.trim() ?? "",
        source: "platform", upstreamId: issued.id, expiresAt: issued.expiresAt,
        issuedByUs: true,
      });
      clearUserModelListCache(me.userId, serviceKey);
      /*
       * 明文只回这一次，而且是因为**中转站刚刚才生成它**——用户需要能复制
       * 去外部用。之后再也读不到（列表只有后四位）。前端必须当场展示并提示
       * 「只显示这一次」。
       */
      return c.json({ ok: true, credential, apiKey: issued.apiKey, showOnce: true });
    } catch (error) {
      // 落库失败 → 回滚上游，别留一把没人管的钥匙。
      if (issued.id) {
        await revokePlatformKey({ sub2apiUrl, accessToken: me.accessToken, upstreamId: issued.id });
      }
      return c.json({
        error: "SAVE_FAILED",
        message: `Key 已生成但保存失败，已在中转站撤销：${error instanceof Error ? error.message : String(error)}`,
      }, 500);
    }
  });

  /**
   * 他在中转站已有的 key。
   *
   * 这条是**默认路径**：授权登录之后就能看见自己的 key，选一把导进来即可，
   * 不必新建、更不必手动复制粘贴。只回后四位与用量，明文留到导入那一步——
   * 列表接口不该是一条批量导出通道。
   */
  app.get("/api/v1/account/credentials/gateway", async (c) => {
    const me = await requireUser(c);
    if (!me) return c.json({ error: "LOGIN_REQUIRED", message: "请先登录。" }, 401);
    try {
      const keys = await listGatewayKeys({
        sub2apiUrl: await deps.sub2apiUrl(), accessToken: me.accessToken,
      });
      const saved = (await listUserCredentials(me.userId)).find(k => k.serviceKey === "gaotk");
      const matchingTails = saved ? keys.filter(k => k.apiKey.slice(-4) === saved.last4) : [];
      const selectedId = keys.find(k => k.id === saved?.upstreamId)?.id
        ?? (matchingTails.length === 1 ? matchingTails[0]!.id : null);
      return c.json({
        keys: keys.map((k) => ({
          selected: k.id === selectedId,
          id: k.id, name: k.name, last4: k.apiKey.slice(-4), status: k.status,
          groupId: k.groupId, groupName: k.groupName ?? null, quota: k.quota, quotaUsed: k.quotaUsed,
          expiresAt: k.expiresAt, lastUsedAt: k.lastUsedAt,
        })),
      });
    } catch (error) {
      return c.json({
        error: "GATEWAY_UNAVAILABLE",
        message: error instanceof Error ? error.message : String(error),
      }, 502);
    }
  });

  /**
   * 接入判定唯一入口：登录了吗 / 有没有可用 Key / 名下 Key 列表（脱敏）。
   * 只读本地镜像 + 服务端缓存，对账只发生在登录回调里。
   * ?refresh=1 强制重拉中转站列表（他刚在中转站建完 Key 回来时用）。
   */
  app.get("/api/v1/account/access-gate", async (c) => {
    c.header("Cache-Control", "no-store");
    const me = await requireUser(c);
    if (!me) {
      if (c.req.header("authorization")) return c.json({ error: { code: "LOGIN_REQUIRED", message: "登录凭据已失效。" } }, 401);
      return c.json({ loggedIn: false, hasKey: false, keys: [], defaultModel: null });
    }
    try {
      const summary = await readGateSummary(
        { userId: me.userId, accessToken: me.accessToken, sub2apiUrl: await deps.sub2apiUrl() },
        c.req.query("refresh") === "1",
      );
      return c.json(summary);
    } catch (error) {
      return c.json({
        error: "GATEWAY_UNAVAILABLE",
        message: error instanceof Error ? error.message : String(error),
      }, 502);
    }
  });

  /** 把中转站里已有的某一把 key 导进来（按 id 选）。 */
  app.post("/api/v1/account/credentials/gateway/import", async (c) => {
    const me = await requireUser(c);
    if (!me) return c.json({ error: "LOGIN_REQUIRED", message: "请先登录。" }, 401);
    if (!hasSecretKey()) {
      return c.json({
        error: "ENCRYPTION_UNAVAILABLE",
        message: "服务端未配置 SKOOB_SECRET_KEY，拒绝以明文保存 API key。",
      }, 503);
    }
    const body = (await c.req.json().catch(() => null)) as {
      keyId?: string; serviceKey?: string; baseUrl?: string;
    } | null;
    const keyId = String(body?.keyId ?? "").trim();
    if (!keyId) return c.json({ error: "INVALID_PAYLOAD", message: "请指定要导入的 Key。" }, 400);
    const serviceKey = body?.serviceKey?.trim() || "gaotk";
    if (!SERVICE_KEY_RE.test(serviceKey)) {
      return c.json({ error: "INVALID_SERVICE", message: "服务商标识不合法。" }, 400);
    }

    try {
      const keys = await listGatewayKeys({
        sub2apiUrl: await deps.sub2apiUrl(), accessToken: me.accessToken,
      });
      const hit = keys.find((k) => k.id === keyId);
      if (!hit) return c.json({ error: "NOT_FOUND", message: "中转站里没有这把 Key。" }, 404);

      const credential = await putUserCredential({
        userId: me.userId, serviceKey, apiKey: hit.apiKey,
        label: hit.name, baseUrl: body?.baseUrl?.trim() ?? "",
        /*
         * source='platform'：它是我们中转站里的 key，退订/到期要能顺着
         * upstreamId 一并处理。但**删除时不吊销上游**——那把是他本来就有的，
         * 不是我们替他建的，我们没资格替他销毁。见 DELETE 分支。
         */
        source: "platform", upstreamId: hit.id, expiresAt: hit.expiresAt,
        issuedByUs: false,
      });
      clearUserModelListCache(me.userId, serviceKey);
      return c.json({ ok: true, credential });
    } catch (error) {
      return c.json({
        error: "IMPORT_FAILED",
        message: error instanceof Error ? error.message : String(error),
      }, 502);
    }
  });

  app.delete("/api/v1/account/credentials/:service", async (c) => {
    const me = await requireUser(c);
    if (!me) return c.json({ error: "LOGIN_REQUIRED", message: "请先登录。" }, 401);
    const serviceKey = decodeURIComponent(c.req.param("service") ?? "").trim();

    const revoked = await revokeUserCredential(me.userId, serviceKey);
    if (!revoked) return c.json({ error: "NOT_FOUND", message: "没有这把 Key。" }, 404);
    clearUserModelListCache(me.userId, serviceKey);

    /*
     * 只吊销**我们替他建的**那种。他自己在中转站建的（导入进来的）只在本地
     * 移除——那把 key 可能还在别处用着，我们没资格替他销毁。
     *
     * 反过来，我们建的必须连上游一起撤：只在本地标 revoked 而上游那把还活着，
     * 等于漏了一把钥匙，用户以为删了、实际还能用。
     */
    let upstreamRevoked: boolean | null = null;
    if (revoked.issuedByUs && revoked.upstreamId) {
      upstreamRevoked = await revokePlatformKey({
        sub2apiUrl: await deps.sub2apiUrl(),
        accessToken: me.accessToken,
        upstreamId: revoked.upstreamId,
      });
    }
    return c.json({ ok: true, credential: revoked, upstreamRevoked });
  });

  /* ── 模型选择 ── */

  app.get("/api/v1/account/models", async (c) => {
    const me = await requireUser(c);
    if (!me) return c.json({ error: "LOGIN_REQUIRED", message: "请先登录。" }, 401);
    return c.json({ config: await readUserModelConfig(me.userId) });
  });

  app.put("/api/v1/account/models", async (c) => {
    const me = await requireUser(c);
    if (!me) return c.json({ error: "LOGIN_REQUIRED", message: "请先登录。" }, 401);
    const body = (await c.req.json().catch(() => null)) as {
      serviceKey?: string | null; defaultModel?: string | null; bulkModel?: string | null;
      overrides?: Record<string, string>; services?: ServiceEntry[];
    } | null;
    if (!body) return c.json({ error: "INVALID_PAYLOAD", message: "请求体不是 JSON。" }, 400);

    try {
      // 只透传实际带来的字段：没带的保持原样（局部更新）。
      // 走收口层：模型与服务商对不上的组合存不进去（见 model-config-write）。
      const { config, cleared } = await saveModelConfigChecked(me.userId, {
        ...(body.serviceKey !== undefined ? { serviceKey: body.serviceKey } : {}),
        ...(body.defaultModel !== undefined ? { defaultModel: body.defaultModel } : {}),
        ...(body.bulkModel !== undefined ? { bulkModel: body.bulkModel } : {}),
        ...(body.overrides !== undefined ? { overrides: body.overrides } : {}),
        ...(body.services !== undefined ? { services: body.services } : {}),
      }, deps.modelProbe);
      return c.json({ ok: true, config, ...(cleared.length > 0 ? { cleared } : {}) });
    } catch (error) {
      if (error instanceof ModelRouteRejected) {
        return c.json({
          error: "MODEL_NOT_ON_SERVICE",
          message: error.message,
          available: error.available,
        }, 400);
      }
      return c.json({
        error: "SAVE_FAILED",
        message: error instanceof Error ? error.message : String(error),
      }, 500);
    }
  });
}
