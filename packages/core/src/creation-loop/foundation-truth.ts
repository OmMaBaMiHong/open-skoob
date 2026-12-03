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

type PlanView = "full" | "workbench" | "cycle";
type Output = Readonly<Record<string, unknown>>;

function planView(output: Output, view: PlanView): Output {
  if (view === "full") return output;
  const { catalog, ...visible } = output;
  if (view === "workbench") return visible;
  const { volumePlan, ...cycle } = visible;
  return cycle;
}

// Keep concurrent reads of the same book material together. Expiry must actually release the value.
const cache = new Map<string, { value: Promise<Output | null>; timer?: ReturnType<typeof setTimeout> }>();
const CACHE_TTL_MS = 60_000;
function evict(key: string) {
  clearTimeout(cache.get(key)?.timer);
  cache.delete(key);
}
onBookFileChanged(({ bookId, relPath }) => {
  const match = /^story\/foundation\/(.+)\.json$/u.exec(relPath);
  if (match) for (const view of ["full", "workbench", "cycle"]) evict(`${bookId}#${match[1]}#${view}`);
});

export async function readFoundationTruth(bookId: string, stepId: string, view: PlanView = "full"): Promise<Output | null> {
  const key = `${bookId}#${stepId}#${view}`;
  const hit = cache.get(key);
  if (hit) return hit.value;
  const value = (async () => {
    try {
      const raw = await getBookPersistence().readFile(bookId, foundationTruthPath(stepId));
      const parsed = raw ? JSON.parse(raw) : null;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? planView(parsed, view) : null;
    } catch {
      return null;
    }
  })();
  if (view === "full" && stepId.startsWith("chapter_plan-")) {
    // A complete historical catalog is shared only by overlapping reads.
    cache.set(key, { value });
    void value.then(() => { if (cache.get(key)?.value === value) evict(key); });
  } else {
    cache.set(key, { value, timer: setTimeout(evict, CACHE_TTL_MS, key).unref() });
  }
  return value;
}

export async function writeFoundationTruth(bookId: string, stepId: string, output: Output): Promise<void> {
  await getBookPersistence().putFile(bookId, foundationTruthPath(stepId), JSON.stringify(output, null, 2));
}

interface StepLike {
  readonly id: string;
  readonly type: string;
  readonly status: string;
  readonly output: Readonly<Record<string, unknown>> | null;
}

/** 已确认的基础设定步骤：输出换成真相源版本（没有就保留快照）。 */
export async function overlayFoundationTruth<T extends StepLike>(bookId: string, steps: ReadonlyArray<T>, view: PlanView = "full", knownTitle?: string): Promise<T[]> {
  if (!bookId) return [...steps];
  const needsTitle = steps.some(step => step.output && (step.type === "intent" || step.type === "title_synopsis"));
  const title = knownTitle?.trim() ?? (needsTitle ? (await getBookPersistence().loadBook(bookId))?.title?.trim() : undefined);
  return Promise.all(steps.map(async (step) => {
    if (!step.output) return step;
    const truth = step.status === "confirmed" && isFoundationStepType(step.type)
      ? await readFoundationTruth(bookId, step.id, step.type === "chapter_plan" ? view : "full") : null;
    let output = truth ?? (step.type === "chapter_plan" ? planView(step.output, view) : step.output);
    // 书名是元数据：改名不重写已确认事件/设定，只在显示与后续生成时采用当前名称。
    if (title && step.type === "intent" && output.intent && typeof output.intent === "object") {
      output = { ...output, intent: { ...output.intent, title } };
    } else if (title && step.type === "title_synopsis") {
      output = { ...output, title };
    }
    return output === step.output ? step : { ...step, output };
  }));
}
