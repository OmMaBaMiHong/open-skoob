/**
 * 天衍仿真平台配置 —— platform_config KV（2026-09-24）。
 *
 * 与书级 algorithm_configs.json 同形（各阶段轮次/平台/开关 + 平台推荐权重 + 气运市场参数），
 * 作为书级之下、代码默认值之上的一层：书级 > 平台级 > rounds-config / 平台注册表。
 * 未配置时为空，行为与代码默认值完全一致。启动读一次、每 60 秒刷新，后台保存立即生效。
 */
import { Hono } from "hono";
import { getPlatformConfig, setPlatformConfig } from "@skoob/core/db";
import {
  getPlatformAlgorithmConfig,
  parseAlgorithmConfig,
  serializeAlgorithmConfig,
  setPlatformAlgorithmConfig,
  STAGE_PLATFORMS,
  STAGE_ROUNDS,
} from "@skoob/tianyan";
import { isAdminRequest } from "./auth-context.js";

export const SIMULATION_CONFIG_KEY = "tianyan.algorithm_config";
const REFRESH_MS = 60_000;

export async function loadSimulationSettings(): Promise<void> {
  try {
    const raw = await getPlatformConfig(SIMULATION_CONFIG_KEY);
    if (!raw?.trim()) {
      setPlatformAlgorithmConfig(null);
      return;
    }
    const parsed = parseAlgorithmConfig(raw);
    // 坏 JSON 保持当前值，不让一次误改把所有书的仿真打回默认或打乱。
    if (parsed) setPlatformAlgorithmConfig(parsed);
    else console.warn(`[simulation-settings] ${SIMULATION_CONFIG_KEY} 不是合法配置，保持当前值`);
  } catch (error) {
    console.warn("[simulation-settings] 读取平台配置失败，保持当前值:", error instanceof Error ? error.message : String(error));
  }
}

export function startSimulationSettingSync(): void {
  void loadSimulationSettings();
  setInterval(() => void loadSimulationSettings(), REFRESH_MS).unref();
}

function validateStages(stages: unknown): string | null {
  if (stages === undefined) return null;
  if (!Array.isArray(stages)) return "stages 必须是数组。";
  for (const entry of stages) {
    if (!entry || typeof entry !== "object") return "stages 每项必须是对象。";
    const { stage, rounds, enabled, platform } = entry as Record<string, unknown>;
    if (typeof stage !== "string" || !stage.trim()) return "stages[].stage 必填。";
    if (rounds !== undefined && (!Number.isInteger(rounds) || (rounds as number) < 0 || (rounds as number) > 200)) return `stages[${stage}].rounds 必须是 0–200 的整数。`;
    if (enabled !== undefined && typeof enabled !== "boolean") return `stages[${stage}].enabled 必须是布尔值。`;
    if (platform !== undefined && typeof platform !== "string") return `stages[${stage}].platform 必须是字符串。`;
  }
  return null;
}

export function createSimulationSettingsRoutes(): Hono {
  const app = new Hono();
  app.get("/api/v1/admin/simulation-settings", async c => {
    if (!await isAdminRequest(c)) return c.json({ error: "ADMIN_REQUIRED" }, 403);
    await loadSimulationSettings();
    return c.json({ config: getPlatformAlgorithmConfig(), defaults: { rounds: STAGE_ROUNDS, platforms: STAGE_PLATFORMS } });
  });
  app.put("/api/v1/admin/simulation-settings", async c => {
    if (!await isAdminRequest(c)) return c.json({ error: "ADMIN_REQUIRED" }, 403);
    const body = await c.req.json().catch(() => null) as { config?: unknown } | null;
    // config: null 表示清空平台层，回到代码默认值。
    if (body?.config === null) {
      await setPlatformConfig(SIMULATION_CONFIG_KEY, "");
      setPlatformAlgorithmConfig(null);
      return c.json({ config: null });
    }
    if (!body?.config || typeof body.config !== "object" || Array.isArray(body.config)) {
      return c.json({ error: "INVALID_BODY", message: "config 必须是对象（与书级 algorithm_configs.json 同形），或 null 清空。" }, 400);
    }
    const stageError = validateStages((body.config as Record<string, unknown>).stages);
    if (stageError) return c.json({ error: "INVALID_BODY", message: stageError }, 400);
    const parsed = parseAlgorithmConfig(JSON.stringify(body.config));
    if (!parsed) return c.json({ error: "INVALID_BODY", message: "config 无法解析。" }, 400);
    await setPlatformConfig(SIMULATION_CONFIG_KEY, serializeAlgorithmConfig(parsed));
    setPlatformAlgorithmConfig(parsed);
    return c.json({ config: parsed });
  });
  return app;
}
