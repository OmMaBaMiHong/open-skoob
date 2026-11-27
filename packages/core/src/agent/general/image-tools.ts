import { Type } from "@sinclair/typebox";
import { GeneralAgentError, type GeneralRunLease, type StoredGeneralArtifact } from "../../db/general-agent-store.js";
import { ResourceRefSchema, type ModelRef, type ResourceRef } from "./contracts.js";
import type { GeneralAttachmentService } from "./attachments.js";
import type { GeneralArtifactService } from "./artifacts.js";
import { inspectGeneralImage, prepareGeneralImage } from "./image-codec.js";
import { generalTextResult, type GeneralCapability } from "./tools.js";

export interface GeneralImageProvider {
  model: ModelRef;
  generate: (task: { kind: "generate" | "edit"; prompt: string; size: string;
    references: { bytes: Uint8Array; mimeType: string }[] }, signal?: AbortSignal) => Promise<{ bytes: Uint8Array; usage?: Record<string, unknown> }>;
}
const Ref = Type.Object({ kind: Type.Union([Type.Literal("attachment"), Type.Literal("artifact")]), id: Type.String({ minLength: 1 }), revision: Type.Integer({ minimum: 1 }) }, { additionalProperties: false });
const Size = Type.Optional(Type.Union([Type.Literal("1024x1024"), Type.Literal("1024x1536"), Type.Literal("1536x1024")]));

export function createGeneralImageTools(options: { lease: GeneralRunLease; attachments: GeneralAttachmentService; artifacts: GeneralArtifactService;
  visionAvailable: boolean; provider?: GeneralImageProvider }): GeneralCapability[] {
  const { lease, attachments, artifacts, provider } = options;
  const read = async (value: unknown) => {
    const ref = ResourceRefSchema.parse(value);
    const original = ref.kind === "attachment" ? await attachments.original(lease.ownerId, lease.sessionId, ref.id, ref.revision)
      : await artifacts.read(lease.ownerId, lease.sessionId, ref.id, ref.revision);
    return { ref, ...await prepareGeneralImage(original.bytes) };
  };
  const result: GeneralCapability[] = [{ available: options.visionAvailable, effect: "read", tool: {
    name: "view_image", label: "查看图片",
    description: "读取会话图片附件或图片产物的实际像素，用于构图、人物、文字与内容识别。返回的是原件的有限分辨率传输副本；细小文字可能不清楚，应明确识别限制。",
    parameters: Type.Object({ source: Ref }, { additionalProperties: false }),
    execute: async (_callId, args, signal) => {
      signal?.throwIfAborted();
      const image = await read((args as { source: ResourceRef }).source);
      signal?.throwIfAborted();
      return { content: [{ type: "text", text: JSON.stringify({ source: image.ref, transformation: image.transformation }) },
        { type: "image", data: image.bytes.toString("base64"), mimeType: image.mimeType }],
        details: { source: image.ref, transformation: image.transformation } };
    },
  } }];
  if (!provider) return result;
  for (const kind of ["generate", "edit"] as const) {
    const staged = new Map<string, StoredGeneralArtifact>();
    result.push({ available: true, effect: "private_write", artifacts: async callId => staged.has(callId) ? [staged.get(callId)!] : [],
      preflight: async args => { if (kind === "edit") for (const ref of (args as { references: ResourceRef[] }).references) await read(ref); }, tool: {
        name: kind === "generate" ? "generate_image" : "edit_image", label: kind === "generate" ? "生成图片" : "修改图片",
        description: `${kind === "generate" ? "根据用户要求生成通用图片或小说封面" : "读取明确引用的原图并按要求修改，不能省略参考图"}。使用用户配置的图片服务 ${provider.model.service} / ${provider.model.model}，返回可继续引用的真实图片产物。`,
        parameters: Type.Object({ prompt: Type.String({ minLength: 1, maxLength: 16000 }), title: Type.String({ minLength: 1, maxLength: 120 }), size: Size,
          ...(kind === "edit" ? { references: Type.Array(Ref, { minItems: 1, maxItems: 8 }) } : {}),
        }, { additionalProperties: false }),
        execute: async (callId, args, signal) => {
          const input = args as { prompt: string; title: string; size?: string; references?: ResourceRef[] };
          const references = [];
          for (const ref of input.references ?? []) references.push(await read(ref));
          signal?.throwIfAborted();
          let generated;
          try { generated = await provider.generate({ kind, prompt: input.prompt, size: input.size ?? "1024x1024", references }, signal); }
          catch (error) {
            if (error instanceof GeneralAgentError && error.code === "IMAGE_PROVIDER_REJECTED") return generalTextResult({ status: "failed", code: error.code, message: error.message });
            throw error; // A transport failure may have occurred after billing: do not silently repeat it.
          }
          signal?.throwIfAborted();
          const info = await inspectGeneralImage(generated.bytes);
          const artifact = await artifacts.stage(lease, callId, { kind: "image", title: input.title, bytes: generated.bytes, mimeType: info.mimeType,
            filename: `${input.title.replace(/[\r\n\0/\\]/g, "_")}.${info.mimeType === "image/jpeg" ? "jpg" : info.mimeType.split("/")[1]}`,
            sourceRefs: references.map(image => image.ref), metadata: { ...info, model: provider.model, operation: kind,
              references: references.map(image => ({ source: image.ref, transformation: image.transformation })), ...(generated.usage ? { usage: generated.usage } : {}) } });
          staged.set(callId, artifact);
          return generalTextResult({ status: "succeeded", summary: kind === "edit" ? "图片已修改" : "图片已生成",
            artifacts: [{ id: artifact.id, revision: artifact.revision, kind: artifact.kind, title: artifact.title }], citations: [], model: provider.model, ...info });
        },
      } });
  }
  return result;
}
