import { GENERAL_ATTACHMENT_MAX_BYTES, type GeneralImageProvider, type ShortFictionCoverRequest } from "@skoob/core";
import { GeneralAgentError } from "@skoob/core/db";

async function jsonResponse(response: Response) {
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new GeneralAgentError([400, 401, 403, 404, 413, 422, 429].includes(response.status) ? "IMAGE_PROVIDER_REJECTED" : "IMAGE_RESULT_UNCERTAIN",
      `图片服务返回 HTTP ${response.status}，未得到可验证图片`);
  }
  const reader = response.body?.getReader();
  if (!reader) throw new GeneralAgentError("IMAGE_RESULT_UNCERTAIN", "图片服务未返回内容");
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    while (true) {
      const piece = await reader.read(); if (piece.done) break;
      size += piece.value.length;
      if (size > GENERAL_ATTACHMENT_MAX_BYTES * 4 / 3 + 1024 * 1024) throw new GeneralAgentError("RESOURCE_LIMIT", "图片服务响应超过处理限制");
      chunks.push(piece.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, any>;
  } catch (error) {
    if (error instanceof GeneralAgentError) throw error;
    throw new GeneralAgentError("IMAGE_RESULT_UNCERTAIN", "图片服务返回内容不完整，不能确认生成结果");
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
}

/** The existing image settings choose the provider. No model or credential fallback is performed here. */
export function createGeneralImageProvider(request: ShortFictionCoverRequest, service: string, styleGuidance?: () => Promise<string>): GeneralImageProvider {
  if (request.api === "responses") throw new GeneralAgentError("IMAGE_PROTOCOL_UNAVAILABLE", "通用图片目前需要 Images 或 Gemini 生图协议，请在生图设置中配置");
  return { model: { service, model: request.model }, generate: async (task, signal) => {
    if (task.kind === "edit" && !task.references.length) throw new GeneralAgentError("IMAGE_REFERENCE_REQUIRED", "修改图片需要实际参考图");
    if (task.kind === "generate" && task.references.length) throw new GeneralAgentError("INVALID_IMAGE_REQUEST", "带参考图时应使用图片编辑");
    const combined = signal ? AbortSignal.any([signal, AbortSignal.timeout(180_000)]) : AbortSignal.timeout(180_000);
    combined.throwIfAborted();
    const guidance = await styleGuidance?.();
    const prompt = [task.prompt, guidance].filter(Boolean).join("\n\n");
    let endpoint: string; let body: string | FormData; let headers: Record<string, string>;
    if (request.api === "gemini") {
      endpoint = `${request.baseUrl.replace(/\/+$/, "")}/models/${encodeURIComponent(request.model)}:generateContent`;
      headers = { "Content-Type": "application/json", "x-goog-api-key": request.apiKey };
      body = JSON.stringify({ contents: [{ role: "user", parts: [{ text: prompt }, ...task.references.map(image => ({ inlineData: {
        mimeType: image.mimeType, data: Buffer.from(image.bytes).toString("base64"),
      } }))] }], generationConfig: { responseModalities: ["TEXT", "IMAGE"], imageConfig: {
        aspectRatio: task.size === "1024x1536" ? "2:3" : task.size === "1536x1024" ? "3:2" : "1:1",
      } } });
    } else {
      const generationEndpoint = request.endpoint ?? `${request.baseUrl.replace(/\/+$/, "")}/images/generations`;
      endpoint = task.kind === "edit" ? generationEndpoint.replace(/\/images\/generations\/?$/, "/images/edits") : generationEndpoint;
      if (task.kind === "edit" && endpoint === generationEndpoint) throw new GeneralAgentError("IMAGE_PROVIDER_REJECTED", "当前图片端点未提供可识别的编辑接口");
      headers = { Authorization: `Bearer ${request.apiKey}` };
      if (task.kind === "edit") {
        const form = new FormData();
        form.set("model", request.model); form.set("prompt", prompt); form.set("size", task.size); form.set("n", "1");
        task.references.forEach((image, index) => form.append("image[]", new Blob([new Uint8Array(image.bytes)], { type: image.mimeType }), `reference-${index}.webp`));
        body = form;
      } else {
        headers["Content-Type"] = "application/json";
        body = JSON.stringify({ model: request.model, prompt, size: task.size, n: 1 });
      }
    }
    const payload = await jsonResponse(await fetch(endpoint, { method: "POST", headers, body, signal: combined, redirect: "error" }));
    const image = request.api === "gemini"
      ? payload.candidates?.flatMap((candidate: any) => candidate.content?.parts ?? []).find((part: any) => part.inlineData?.data || part.inline_data?.data)
      : payload.data?.find((item: any) => typeof item.b64_json === "string");
    const base64 = request.api === "gemini" ? image?.inlineData?.data ?? image?.inline_data?.data : image?.b64_json;
    if (typeof base64 !== "string" || !base64.length || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) throw new GeneralAgentError("IMAGE_RESULT_UNCERTAIN", "图片服务未返回有效的内嵌图片数据，生成结果需核实");
    return { bytes: Buffer.from(base64, "base64"), ...(payload.usage ? { usage: payload.usage } : payload.usageMetadata ? { usage: payload.usageMetadata } : {}) };
  } };
}
