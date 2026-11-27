import type { TianwangDeconstructionStatus } from "./api";

interface BookState {
  readonly ready: boolean;
  readonly status: TianwangDeconstructionStatus;
  readonly canUse?: boolean;
}

/** Catalog visibility and source usability are separate: pending books remain browseable. */
export function bookTemplateState(book: BookState) {
  const progress = book.status === "in_progress" || book.status === "partial";
  const failed = book.status === "failed";
  return {
    progress, failed,
    label: book.ready ? book.canUse === false ? "已拆书 · 暂不可用" : "已拆书 · 可用"
      : progress ? "拆书中" : failed ? "拆书失败" : "待拆书",
    actionLabel: book.ready ? book.canUse === false ? "暂不可二创" : "用此模板"
      : progress ? "查看进度" : failed ? "查看失败原因" : "去拆书",
  };
}

/** Prefer usable results, then other completed books and real covers; retain the whole catalog. */
export function prioritizeBookTemplates<T extends BookState & { readonly coverUrl?: string | null }>(books: readonly T[]): T[] {
  const priority = (book: T) => book.ready ? book.canUse === false ? 1 : 2 : 0;
  return [...books].sort((a, b) => priority(b) - priority(a) || Number(Boolean(b.coverUrl)) - Number(Boolean(a.coverUrl)));
}
