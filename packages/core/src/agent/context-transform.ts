import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { createBookTruthContextProjector, createBookTruthContextTransform, type BookTruthContextPlan } from "@skoob/memory/context";
import { join } from "node:path";
import { createBookFs } from "../state/book-fs.js";
import type { ContextCompressionCallback } from "../models/context-compression.js";

/** Core compatibility adapter for the book context policy owned by Memory. */
export function createBookContextTransform(
  bookId: string | null,
  projectRoot: string,
  options: { readonly onContextCompression?: ContextCompressionCallback } = {},
): (messages: AgentMessage[], signal?: AbortSignal) => Promise<AgentMessage[]> {
  const booksDir = join(projectRoot, "books");
  return createBookTruthContextTransform({
    bookId,
    booksDir,
    fs: createBookFs(booksDir),
    onContextCompression: options.onContextCompression,
  });
}

/** Projector form: the session pipeline budgets the pack before compressing history. */
export function createBookContextPlanner(
  bookId: string | null,
  projectRoot: string,
  options: { readonly onContextCompression?: ContextCompressionCallback } = {},
): (messages: AgentMessage[]) => Promise<BookTruthContextPlan> {
  const booksDir = join(projectRoot, "books");
  const projector = createBookTruthContextProjector({
    bookId,
    booksDir,
    fs: createBookFs(booksDir),
    onContextCompression: options.onContextCompression,
  });
  return (messages) => projector.prepare(messages);
}
