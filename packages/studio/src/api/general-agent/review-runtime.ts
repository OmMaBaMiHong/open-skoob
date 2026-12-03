import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { executeReview } from "./review-executor.js";
import { GeneralAgentError } from "@skoob/core/db";
import { waitForRuntimeOperation } from "@skoob/core";

export interface ReviewResult {
  status: "succeeded" | "failed" | "cancelled"; error?: string; answer: string;
  children: Array<{ session: string; nativeStatus: string; result: unknown; reads: Array<{ tool: string; isError: boolean; result?: unknown }> }>;
  usage: Array<{ session: string; index: number; model: string; usage: { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number }; stopReason: string }>;
}
export interface ReviewInvocation {
  root: string; ownerId: string; sessionId: string; runId: string; callId: string;
  model: { id: string; api: string; baseUrl: string; contextWindow: number; maxTokens: number; reasoning: boolean; compat?: unknown };
  apiKey: string; prompt: string; identity: unknown; chapter: number; signal?: AbortSignal;
  assertActive(): Promise<void>;
  invoke(name: string, args: unknown): Promise<unknown>;
  progress(): void;
}
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Owns one durable review using the shared Skoob runtime and host-scoped reads. */
export async function runChapterReview(input: ReviewInvocation): Promise<ReviewResult> {
  input.signal?.throwIfAborted();
  if (input.signal) await waitForRuntimeOperation(input.assertActive, input.signal);
  else await input.assertActive();
  const directory = join(input.root, "chapter-reviews", hash([input.ownerId, input.sessionId, input.runId, input.callId]));
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const requestHash = hash([input.identity, input.model, input.prompt]);
  try {
    await writeFile(join(directory, "request.json"), JSON.stringify({ requestHash, ownerId: input.ownerId, sessionId: input.sessionId, runId: input.runId, callId: input.callId }), { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const original = JSON.parse(await readFile(join(directory, "request.json"), "utf8"));
    if (original.requestHash !== requestHash) throw new GeneralAgentError("IDEMPOTENCY_CONFLICT", "同一审校任务不能更换输入或模型", 409);
    try { return JSON.parse(await readFile(join(directory, "result.json"), "utf8")) as ReviewResult; }
    catch { throw new GeneralAgentError("REVIEW_RESULT_UNCERTAIN", "已有审校记录尚无最终回执，不能自动重复调用模型；请检查保留的子任务记录", 409); }
  }

  let result: ReviewResult | undefined;
  try {
    result = await executeReview(input, directory);
    return result;
  } finally {
    result ??= { status: input.signal?.aborted ? "cancelled" : "failed", error: "审校未完成；已有会话保留，未自动重跑", answer: "", children: [], usage: [] };
    await writeFile(join(directory, "result.json"), JSON.stringify(result, null, 2), { mode: 0o600 });
  }
}
