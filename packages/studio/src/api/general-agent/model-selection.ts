import { createLLMClient, resolveServiceModel, type ProjectConfig } from "@skoob/core";
import { GeneralAgentError } from "@skoob/core/db";

/** Exact model selection shared by general chat and its background workflows. */
export async function resolveGeneralModel(root: string, config: ProjectConfig,
  selection: { service?: string; model?: string },
  entry?: { baseUrl?: string; apiFormat?: "chat" | "responses"; stream?: boolean }) {
  if (!selection.service || !selection.model) throw new GeneralAgentError("MODEL_SELECTION_MISSING", "任务缺少已确认的模型，不能使用默认模型");
  const resolved = await resolveServiceModel(selection.service, selection.model, root, entry?.baseUrl, entry?.apiFormat);
  const client = createLLMClient({ ...config.llm, service: selection.service, model: selection.model,
    apiKey: resolved.apiKey, baseUrl: resolved.model.baseUrl,
    ...(entry?.apiFormat ? { apiFormat: entry.apiFormat } : {}), ...(entry?.stream !== undefined ? { stream: entry.stream } : {}),
  } as never);
  // Relay aliases may be absent from the SDK registry. Reuse the selected
  // workflow client's existing budget; do not change the model or transport.
  const contextWindow = resolved.model.contextWindow > 0 ? resolved.model.contextWindow
    : client._piModel?.contextWindow ?? resolved.model.contextWindow;
  return { ...resolved, model: { ...resolved.model, contextWindow }, client, selection: { service: selection.service, model: selection.model } };
}
