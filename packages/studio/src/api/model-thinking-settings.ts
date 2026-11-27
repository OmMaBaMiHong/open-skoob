/**
 * 模型思考平台开关 —— platform_config KV，默认开（2026-10-20 裁决，推翻
 * 2026-09-23 的默认关；用户对思考模式的显式表态存自己的键，优先级最高）。
 *
 * core 的 provider/agent 只认进程内的 isModelThinkingEnabled()；这里负责把数据库里的
 * 值同步进去：启动时读一次，之后每 60 秒刷新（多实例或直接改库也能生效），
 * 后台保存时立即写入。读库失败保持当前值（进程默认开），不能因为配置读失败把思考关掉。
 * **键不存在（从未设置过）视为开启**；显式存过 "false" 的仍尊重显式关闭。
 */
import { Hono } from "hono";
import { getPlatformConfig, queryStrict, setPlatformConfig } from "@skoob/core/db";
import { platformOwnerId } from "./platform-identity.js";
import { BUILTIN_CAPABILITY_RULES, customCapabilityRules, isModelThinkingEnabled, parseCapabilityRules, setCustomCapabilityRules, setModelThinkingEnabled, setThinkingNodeOverrides, thinkingNodeOverrides } from "@skoob/core";
import { isAdminRequest } from "./auth-context.js";

export const MODEL_THINKING_CONFIG_KEY = "llm.thinking_enabled";
/** 按节点覆盖（JSON 对象：{ "deconstruct.entity relations": true }），见 core thinking-policy。 */
export const MODEL_THINKING_NODES_KEY = "llm.thinking_nodes";
/** 厂商请求能力的追加规则（JSON 数组，见 core model-capabilities），优先于代码内置规则。 */
export const REQUEST_CAPABILITIES_KEY = "llm.request_capabilities";

function loadCapabilityRules(raw: string | null): void {
  if (!raw?.trim()) { setCustomCapabilityRules([]); return; }
  try {
    const { rules, errors } = parseCapabilityRules(JSON.parse(raw));
    if (errors.length) console.warn(`[model-capabilities] 已忽略 ${errors.length} 条非法规则：${errors.join("；")}`);
    setCustomCapabilityRules(rules);
  } catch {
    // 坏 JSON 保持当前规则，不让一次误改把所有模型的请求参数打乱。
    console.warn(`[model-capabilities] ${REQUEST_CAPABILITIES_KEY} 不是合法 JSON，保持当前规则`);
  }
}

function parseNodes(raw: string | null): Record<string, boolean> {
  if (!raw?.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter(([key, value]) => key.trim() && typeof value === "boolean")) as Record<string, boolean>;
  } catch {
    console.warn("[model-thinking] llm.thinking_nodes 不是合法 JSON，按节点覆盖已忽略");
    return {};
  }
}
const REFRESH_MS = 60_000;

function parseEnabled(raw: string | null): boolean {
  // 未设置过 = 跟随新默认（开）；显式存过的值原样解析。
  if (raw === null) return true;
  return ["1", "true", "on", "yes"].includes(raw.trim().toLowerCase());
}

export async function loadModelThinkingSetting(): Promise<boolean> {
  try {
    setModelThinkingEnabled(parseEnabled(await getPlatformConfig(MODEL_THINKING_CONFIG_KEY)));
    setThinkingNodeOverrides(parseNodes(await getPlatformConfig(MODEL_THINKING_NODES_KEY)));
    loadCapabilityRules(await getPlatformConfig(REQUEST_CAPABILITIES_KEY));
  } catch (error) {
    console.warn("[model-thinking] 读取平台配置失败，保持当前值:", error instanceof Error ? error.message : String(error));
  }
  return isModelThinkingEnabled();
}

export function startModelThinkingSettingSync(): void {
  void loadModelThinkingSetting();
  setInterval(() => void loadModelThinkingSetting(), REFRESH_MS).unref();
}

export function createModelThinkingRoutes(): Hono {
  const app = new Hono();
  app.get("/api/v1/admin/model-settings", async c => {
    if (!await isAdminRequest(c)) return c.json({ error: "ADMIN_REQUIRED" }, 403);
    return c.json({ thinkingEnabled: await loadModelThinkingSetting(), thinkingNodes: thinkingNodeOverrides(), platformOwner: await platformOwnerView(),
      capabilityRules: { builtin: BUILTIN_CAPABILITY_RULES, custom: customCapabilityRules() } });
  });
  app.put("/api/v1/admin/model-settings", async c => {
    if (!await isAdminRequest(c)) return c.json({ error: "ADMIN_REQUIRED" }, 403);
    const body = await c.req.json().catch(() => null) as { thinkingEnabled?: unknown; thinkingNodes?: unknown; capabilityRules?: unknown } | null;
    if (typeof body?.thinkingEnabled !== "boolean") return c.json({ error: "INVALID_BODY", message: "thinkingEnabled 必须是布尔值。" }, 400);
    if (body.thinkingNodes !== undefined && (typeof body.thinkingNodes !== "object" || body.thinkingNodes === null || Array.isArray(body.thinkingNodes)
      || Object.values(body.thinkingNodes).some((value) => typeof value !== "boolean"))) {
      return c.json({ error: "INVALID_BODY", message: "thinkingNodes 必须是 { 节点名: 布尔值 } 对象。" }, 400);
    }
    let capabilityRules: ReturnType<typeof parseCapabilityRules>["rules"] | undefined;
    if (body.capabilityRules !== undefined) {
      const parsed = parseCapabilityRules(body.capabilityRules);
      if (parsed.errors.length) return c.json({ error: "INVALID_BODY", message: `厂商请求规则有误：${parsed.errors.join("；")}` }, 400);
      capabilityRules = parsed.rules;
    }
    await setPlatformConfig(MODEL_THINKING_CONFIG_KEY, String(body.thinkingEnabled));
    setModelThinkingEnabled(body.thinkingEnabled);
    if (body.thinkingNodes !== undefined) {
      const nodes = body.thinkingNodes as Record<string, boolean>;
      await setPlatformConfig(MODEL_THINKING_NODES_KEY, JSON.stringify(nodes));
      setThinkingNodeOverrides(nodes);
    }
    if (capabilityRules) {
      await setPlatformConfig(REQUEST_CAPABILITIES_KEY, JSON.stringify(capabilityRules));
      setCustomCapabilityRules(capabilityRules);
    }
    return c.json({ thinkingEnabled: body.thinkingEnabled, thinkingNodes: thinkingNodeOverrides(),
      capabilityRules: { builtin: BUILTIN_CAPABILITY_RULES, custom: customCapabilityRules() } });
  });
  return app;
}

/** 平台功能（天工审校、天魔脑洞等）按谁的 Key 计费——在后台页上明示，便于核算成本。 */
async function platformOwnerView(): Promise<{ id: string; email: string } | null> {
  try {
    const id = await platformOwnerId();
    const rows = await queryStrict<{ email: string }>("SELECT email FROM app_user WHERE slug = $1", [id]);
    return { id, email: rows[0]?.email ?? "" };
  } catch {
    return null;
  }
}
