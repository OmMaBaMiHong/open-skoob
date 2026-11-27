/**
 * 写书时取母本素材 —— 卷与循环、章节细纲、正文三步共用的入口。
 *
 * 以前只有建书的 foundation 看得到母本（SKILL 正文后附的世界观与主要角色），
 * 卷循环、细纲、正文一条母本内容都拿不到，写到后面就和母本没关系了。
 *
 * 素材一律按母本 Skill 的链接到原处现查（studio 注入实现：图谱里同进度的循环、
 * 混合检索命中的章节卡），这里不存、不缓存任何母本内容。
 */

export interface SourceReferenceRequest {
  readonly bookId: string;
  /** 本书选的母本：本地 novel-source-* 或已授权的 cloud:*；*-policy 是二创方式。 */
  readonly templateIds: ReadonlyArray<string>;
  readonly stage: "volume" | "chapter";
  /** 检索用的一句话：本卷目标 / 本章目录摘要。 */
  readonly query: string;
  readonly chapterStart: number;
  readonly chapterEnd: number;
  readonly targetChapters: number;
  /** 作者在意图卡里给的方向（魔改怎么改、保留什么、替换什么）。 */
  readonly direction?: string;
  readonly signal?: AbortSignal;
}

export type SourceReferencePort = (request: SourceReferenceRequest) => Promise<string>;

let port: SourceReferencePort | null = null;

/** studio 启动时注入一次。 */
export function setSourceReferencePort(next: SourceReferencePort | null): void {
  port = next;
}

/**
 * 本书没选母本返回空串。选了母本但没装配查询端、或查询失败，原样抛——
 * 不能让「母本没用上」悄悄发生。
 */
export async function sourceReferenceFor(request: SourceReferenceRequest): Promise<string> {
  const hasSource = request.templateIds.some((id) => id.startsWith("novel-source-") || id.startsWith("cloud:"));
  if (!port) {
    if (hasSource) throw new Error("本书选了母本，但母本素材查询未装配（studio 未注入 SourceReferencePort）。");
    return "";
  }
  // 查询端先恢复作品保存的母本；不能以本步骤漏传 ID 判定为原创。
  const text = await port(request);
  if (hasSource && !text.trim()) throw new Error("本书选了母本，但母本素材读取为空，请重试当前步骤。");
  return text;
}

/**
 * 写书流程用这个：母本是二创的参考项，取不到时把可重试错误交给当前步骤，
 * 不允许悄悄按“没有母本引用”继续生成。
 */
export async function sourceReferenceOrSkip(request: SourceReferenceRequest, notify?: (message: string) => void): Promise<string> {
  try {
    return await sourceReferenceFor(request);
  } catch (error) {
    request.signal?.throwIfAborted();
    const reason = error instanceof Error ? error.message : String(error);
    console.warn(`[source-reference] ${request.bookId} ${request.stage} ${request.chapterStart}-${request.chapterEnd}：${reason}`);
    notify?.(`${request.stage === "volume" ? "这一卷" : "这一章"}母本素材暂不可用（${reason}），可重试本步骤。`);
    throw new Error(`母本素材读取失败：${reason}。请重试当前写书步骤。`);
  }
}

/** 从步骤输入里取请求的公共部分。 */
export function sourceReferenceBase(input: Readonly<Record<string, unknown>>): Pick<SourceReferenceRequest, "bookId" | "templateIds" | "targetChapters" | "direction"> {
  const card = input.intentCard as { instruction?: unknown } | undefined;
  const direction = typeof card?.instruction === "string" && card.instruction.trim()
    ? card.instruction.trim()
    : typeof input.inspiration === "string" ? input.inspiration.trim() : "";
  return {
    bookId: String(input.bookId ?? ""),
    templateIds: Array.isArray(input.templateIds) ? input.templateIds.filter((id): id is string => typeof id === "string") : [],
    targetChapters: typeof input.targetChapters === "number" && input.targetChapters > 0 ? input.targetChapters : 500,
    ...(direction ? { direction } : {}),
  };
}
