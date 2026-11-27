import type { ModelInfo } from "@skoob/core";

type Label = { name: string; free: boolean };
const TTL = 10 * 60 * 1000;
let cached: { at: number; labels: Map<string, Label> } | undefined;
let pending: Promise<Map<string, Label>> | undefined;
const isFreeId = (id: string) => /(?:[:/-]free)$/.test(id) || /^(?:openskoob-)?big-pickle$/.test(id);
const zeroPrice = (cost: Record<string, unknown> | undefined, input: string, output: string) =>
  !!cost && cost[input] !== undefined && cost[output] !== undefined
  && Object.values(cost).every(v => (typeof v === "number" || (typeof v === "string" && v.trim() !== "")) && Number(v) === 0);

function cleanName(name: string): string {
  return name.replace(/\s*\(free\)\s*$/i, "").replace(/(?:\s*[·:-]?\s+|[:/-])free$/i, "").replace(/:\s+/g, " / ").trim();
}

function fallbackName(id: string): string {
  return cleanName(id.replace(/^openskoob-/, "")).split(/[-\s]+/).map(word => ({
    deepseek: "DeepSeek", nvidia: "NVIDIA", mimo: "MiMo", v4: "V4",
  })[word.toLowerCase()] ?? word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
}

async function loadLabels(refresh: boolean): Promise<Map<string, Label>> {
  if (!refresh && cached && Date.now() - cached.at < TTL) return cached.labels;
  if (pending) return pending;
  pending = (async () => {
    // 公共元数据缓存不含用户目录或凭证；授权仍由中转站 /models 决定。
    const labels = new Map(cached?.labels);
    await Promise.all([
      (async () => {
        try {
          const response = await fetch("https://api.kilo.ai/api/openrouter/models", { signal: AbortSignal.timeout(5000) });
          if (!response.ok) return;
          const body = await response.json() as { data?: Array<{ id?: unknown; name?: unknown; pricing?: Record<string, unknown> }> };
          for (const model of body.data ?? []) {
            if (typeof model.id === "string" && typeof model.name === "string") labels.set(model.id, {
              name: cleanName(model.name), free: zeroPrice(model.pricing, "prompt", "completion"),
            });
          }
        } catch { /* 元数据不可用时保留名称缓存，模型调用不依赖此请求。 */ }
      })(),
      (async () => {
        try {
          const response = await fetch("https://models.dev/api.json", { signal: AbortSignal.timeout(5000) });
          if (!response.ok) return;
          const body = await response.json() as { opencode?: { models?: Record<string, unknown> } };
          for (const [id, value] of Object.entries(body.opencode?.models ?? {})) {
            const model = value as { name?: string; cost?: Record<string, unknown> };
            if (typeof model.name === "string") labels.set(id, { name: cleanName(model.name), free: zeroPrice(model.cost, "input", "output") });
          }
        } catch { /* OpenCode 的 /models 仅提供 ID，名称取其使用的 models.dev 元数据。 */ }
      })(),
    ]);
    cached = { at: Date.now(), labels };
    return labels;
  })().finally(() => { pending = undefined; });
  return pending;
}

/** 只改显示名称，绝不把公共目录里的模型加入当前用户的授权列表或改写请求 ID。 */
export async function labelGatewayModels(models: ReadonlyArray<ModelInfo>, refresh = false): Promise<ModelInfo[]> {
  if (!models.some(m => isFreeId(m.id))) return [...models];
  const labels = await loadLabels(refresh);
  return models.map(model => {
    if (!isFreeId(model.id)) return model;
    if (model.id === "openrouter/free") return { ...model, name: "自动选择免费模型 · Free" };
    const label = labels.get(model.id) ?? labels.get(model.id.replace(/^openskoob-/, ""));
    const name = label?.name || (model.name !== model.id ? cleanName(model.name) : fallbackName(model.id));
    return { ...model, name: `${name}${label?.free === false ? "" : " · Free"}` };
  });
}
