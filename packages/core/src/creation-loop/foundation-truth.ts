/**
 * 基础设定的真相源（2026-09-24）：世界观、书名简介、大纲、角色、卷规划的结构化结果
 * 在确认时存一份到书稿真相源 story/foundation/<stepId>.json。
 *
 * 以前后续步骤一律从流程步骤快照（workflow_events）取这些数据：作者在聊天里改名、
 * 写真相文件、修订设定改的是书稿文件，下一章照样按旧快照生成，工作台也显示旧快照。
 * 现在生成与显示都先读这里，没有才退回快照（兼容改造前的书）。改名等编辑工具改的是书稿全部
 * 可编辑文件，这里的 JSON 一并被改到——修改哪处，哪处生效。
 */
import { getBookPersistence, onBookFileChanged } from "../state/book-persistence.js";

/** 需要以真相源为准的步骤类型（章节正文另有 chapters/ 文件，不在这里）。 */
const FOUNDATION_TYPES = new Set(["worldview", "title_synopsis", "outline", "character", "chapter_plan"]);

export function isFoundationStepType(type: string): boolean {
  return FOUNDATION_TYPES.has(type);
}

export function foundationTruthPath(stepId: string): string {
  return `story/foundation/${stepId}.json`;
}

/** 进程内缓存：工作台轮询状态很频繁，不能每次都读对象存储；真相源一变立即失效。 */
const cache = new Map<string, { value: Readonly<Record<string, unknown>> | null; at: number }>();
const CACHE_TTL_MS = 60_000;
onBookFileChanged((event) => {
  const match = /^story\/foundation\/(.+)\.json$/u.exec(event.relPath);
  if (match) cache.delete(`${event.bookId}#${match[1]}`);
});

export async function readFoundationTruth(bookId: string, stepId: string): Promise<Readonly<Record<string, unknown>> | null> {
  const key = `${bookId}#${stepId}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;
  let value: Readonly<Record<string, unknown>> | null = null;
  try {
    const raw = await getBookPersistence().readFile(bookId, foundationTruthPath(stepId));
    const parsed = raw ? JSON.parse(raw) as unknown : null;
    value = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Readonly<Record<string, unknown>> : null;
  } catch {
    value = null;
  }
  cache.set(key, { value, at: Date.now() });
  return value;
}

export async function writeFoundationTruth(bookId: string, stepId: string, output: Readonly<Record<string, unknown>>): Promise<void> {
  await getBookPersistence().putFile(bookId, foundationTruthPath(stepId), JSON.stringify(output, null, 2));
  cache.set(`${bookId}#${stepId}`, { value: output, at: Date.now() });
}

interface StepLike {
  readonly id: string;
  readonly type: string;
  readonly status: string;
  readonly output: Readonly<Record<string, unknown>> | null;
}

/** 已确认的基础设定步骤：输出换成真相源版本（没有就保留快照）。 */
export async function overlayFoundationTruth<T extends StepLike>(bookId: string, steps: ReadonlyArray<T>): Promise<T[]> {
  if (!bookId) return [...steps];
  const book = await getBookPersistence().loadBook(bookId);
  const title = book?.title?.trim();
  return Promise.all(steps.map(async (step) => {
    if (!step.output) return step;
    const truth = step.status === "confirmed" && isFoundationStepType(step.type)
      ? await readFoundationTruth(bookId, step.id) : null;
    let output = truth ?? step.output;
    // 书名是元数据：改名不重写已确认事件/设定，只在显示与后续生成时采用当前名称。
    if (title && step.type === "intent" && output.intent && typeof output.intent === "object") {
      output = { ...output, intent: { ...output.intent, title } };
    } else if (title && step.type === "title_synopsis") {
      output = { ...output, title };
    }
    return output === step.output ? step : { ...step, output };
  }));
}
