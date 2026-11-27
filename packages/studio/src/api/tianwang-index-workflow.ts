import { createHash } from "node:crypto";
import { readFile as readFileManaged, readdir as readdirManaged, writeFile as writeFileManaged } from "@skoob/core";
import { join, resolve } from "node:path";
import { z } from "zod";
import {
  ingestTianwangNovelIndex,
  type TianwangChunkStore,
  type TianwangEmbedder,
} from "@skoob/tianwang";
import type {
  ArtifactRef,
  WorkflowPlan,
  WorkflowStepContext,
  WorkflowStepExecutor,
} from "@skoob/core";

const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/u);
const IndexStepInputSchema = z.object({
  projectRoot: z.string().min(1),
  bookDir: z.string().min(1),
  canonicalPath: z.string().min(1).optional(),
  bookId: z.string().min(1),
  title: z.string().min(1),
  sourceSha256: Sha256Schema.optional(),
}).strict();
const BookIdSchema = z.object({ id: z.string().min(1) }).passthrough();

export function buildTianwangIndexWorkflowPlan(input: {
  readonly workflowId: string;
  readonly projectRoot: string;
  readonly bookDir: string;
  readonly bookId: string;
  readonly title: string;
}): WorkflowPlan {
  const stepInput = IndexStepInputSchema.parse({
    projectRoot: resolve(input.projectRoot),
    bookDir: resolve(input.bookDir),
    bookId: input.bookId,
    title: input.title,
  });
  return {
    id: input.workflowId,
    mode: "index",
    steps: [{
      id: "tianwang-index-build",
      type: "tianwang-index-build",
      version: 1,
      input: stepInput,
      requiresReview: false,
    }],
  };
}

export function createTianwangIndexWorkflowExecutor(options: {
  readonly projectRoot: string;
  readonly bookDir: string;
  readonly chunkStore: Pick<TianwangChunkStore, "replaceBookChunks" | "ensureSchema" | "linkChunkGraph">;
  readonly embedder: TianwangEmbedder;
}): WorkflowStepExecutor {
  const projectRoot = resolve(options.projectRoot);
  const bookDir = resolve(options.bookDir);
  return {
    type: "tianwang-index-build",
    version: 1,
    fingerprint: digestJson,
    async execute(context, rawInput) {
      const input = IndexStepInputSchema.parse(rawInput);
      if (resolve(input.projectRoot) !== projectRoot || resolve(input.bookDir) !== bookDir) {
        throw new Error("Tianwang index workflow paths changed after planning.");
      }
      if (input.canonicalPath && input.sourceSha256) {
        // 母本归一正文在对象存储；走门面（books/ 段也能回读持久层文本）。
        const canonical = await readFileManaged(resolve(input.canonicalPath));
        if (digest(canonical) !== input.sourceSha256) {
          throw new Error("Tianwang index canonical source changed after planning.");
        }
      }
      // book.json 在 PG（门面 book.json 键特例），走门面读。
      const book = BookIdSchema.parse(JSON.parse(await readFileManaged(join(bookDir, "book.json"), "utf-8")));
      if (book.id !== input.bookId) {
        throw new Error(`Tianwang index source book ${book.id} does not match ${input.bookId}.`);
      }
      await options.chunkStore.ensureSchema(options.embedder.dimensions);
      const { index, chunkCount } = await abortOnSignal(context.signal, ingestTianwangNovelIndex({
        bookDir,
        // 写书的书稿在真相源：经 core 门面读写，不读本机盘。
        io: { readFile: (path) => readFileManaged(path, "utf-8"), readdir: (path) => readdirManaged(path), writeFile: (path, content) => writeFileManaged(path, content, "utf-8") },
        chunkStore: options.chunkStore,
        embedder: options.embedder,
      }));
      const artifact = await writeIndexArtifact(context, index);
      return {
        artifacts: [artifact],
        output: {
          bookId: index.bookId,
          sourceRevision: index.sourceRevision,
          chapterCount: index.chapters.length,
          chunkCount,
        },
        usage: { tokens: 0, costUsd: 0 },
      };
    },
  };
}

async function writeIndexArtifact(
  context: WorkflowStepContext,
  index: unknown,
): Promise<ArtifactRef> {
  return context.artifacts.write({
    workflowId: context.workflowId,
    stepId: context.stepId,
    artifactId: "tianwang-index",
    kind: "tianwang-index",
    schemaVersion: 2,
    relativePath: "tianwang-index.json",
    content: `${JSON.stringify(index, null, 2)}\n`,
  });
}

function abortOnSignal<T>(signal: AbortSignal, promise: Promise<T>): Promise<T> {
  return new Promise<T>((resolvePromise, reject) => {
    const onAbort = () => {
      reject(signal.reason instanceof Error ? signal.reason : new Error("Tianwang index build aborted."));
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    void promise.then(resolvePromise, reject).finally(() => {
      signal.removeEventListener("abort", onAbort);
    });
  });
}

function digest(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function digestJson(value: Readonly<Record<string, unknown>>): string {
  return digest(JSON.stringify(value));
}
