import { getBookPersistence } from "@skoob/core";
type CreationProgressEvent = { stage: string; status: "running" | "done" | "skipped" | "error"; message: string };

/** 每章一份公开执行日志，复用书籍 SSE；仅阶段变化时落盘，不逐 token 写日志。 */
export function createCreationActivity(bookId: string, stepId: string, requestId: string | undefined, broadcast: (event: string, data: unknown) => void) {
  const items: Array<CreationProgressEvent & { updatedAt: number }> = [];
  let revision = 0;
  let writes = Promise.resolve();
  const report = (event: CreationProgressEvent) => {
    const item = { ...event, updatedAt: Date.now() };
    const index = items.findIndex(i => i.stage === event.stage);
    if (index < 0) items.push(item); else items[index] = item;
    const snapshot = { bookId, stepId, requestId, revision: ++revision, updatedAt: item.updatedAt, items: [...items] };
    broadcast("creation-loop:activity", snapshot);
    const text = JSON.stringify(snapshot);
    writes = writes.then(() => getBookPersistence().putFile(bookId, `.runtime/creation-activity/${stepId}.json`, text))
      .catch(error => {
        // This cumulative progress log is secondary to the actual chapter result.
        console.warn("[creation-activity] snapshot write failed", bookId, stepId, snapshot.revision, error);
      });
  };
  return {
    report,
    fail(message: string) { report({stage:items.filter(i => i.status === "running").at(-1)?.stage ?? "workflow",status:"error",message}); },
    async flush() { await writes; },
  };
}
