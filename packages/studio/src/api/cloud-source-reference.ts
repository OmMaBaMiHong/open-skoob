import type { SourceReferencePort, SourceReferenceRequest } from "@skoob/core";

export interface CloudSourceReferenceDeps {
  /** Must resolve from trusted request/book ownership context, never model input. */
  readonly resolveOwner: (request: SourceReferenceRequest) => string | null | Promise<string | null>;
  /** CloudTemplates rechecks publication/use rights and calls the official same-stage renderer. */
  readonly readReference: (owner: string, ref: string, request: SourceReferenceRequest) => Promise<{ skillId: string; text: string }>;
  readonly renderLocal?: SourceReferencePort;
}

/**
 * Local references retain the existing graph renderer. Cloud references call the
 * official stage renderer and append its result without re-projecting remote assets.
 */
export function createCloudSourceReferencePort(deps: CloudSourceReferenceDeps): SourceReferencePort {
  return async (request) => {
    const cloudRefs = [...new Set(request.templateIds.filter((id) => id.startsWith("cloud:")))];
    const localIds = request.templateIds.filter((id) => !id.startsWith("cloud:"));
    const hasLocalReference = localIds.some((id) => id.startsWith("novel-source-"));

    if (cloudRefs.length === 0 && !hasLocalReference) return "";

    const localTask = hasLocalReference
      ? (async () => {
        if (!deps.renderLocal) throw new Error("本地母本素材查询未装配。");
        const text = await deps.renderLocal({ ...request, templateIds: localIds });
        if (!text.trim()) throw new Error("本地母本没有返回当前阶段的参考素材。");
        return text;
      })()
      : Promise.resolve("");

    if (cloudRefs.length === 0) return localTask;

    const ownerTask = (async () => {
      const resolvedOwner = await deps.resolveOwner(request);
      const owner = resolvedOwner?.trim();
      if (!owner) throw new Error("云端母本取材需要可信登录身份，不能使用模型提供的用户身份。");
      return owner;
    })();

    const [localText, owner] = await Promise.all([localTask, ownerTask]);
    request.signal?.throwIfAborted();
    const cloudBlocks = await Promise.all(cloudRefs.map(async (ref) => {
      request.signal?.throwIfAborted();
      const result = await deps.readReference(owner, ref, request);
      request.signal?.throwIfAborted();
      const skillId = typeof result.skillId === "string" ? result.skillId.trim() : "";
      const text = typeof result.text === "string" ? result.text : "";
      if (!skillId) throw new Error(`云端母本 ${ref} 未返回真实 skillId，无法读取同进度素材。`);
      if (!text.trim()) throw new Error(`云端母本 ${ref} 没有返回当前阶段的参考素材。`);
      return `## 云端母本 ${ref} [source:${ref}; skill:${skillId}]\n\n${text}`;
    }));

    return [localText, ...cloudBlocks].filter(Boolean).join("\n\n");
  };
}
