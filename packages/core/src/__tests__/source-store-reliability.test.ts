import { createServer } from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetS3ForTest, __setS3ForTest, getS3, withSourceStoreSignal } from "../db/source-store.js";
import { putAnalysisFile, readAnalysisFile, readSourceOriginal } from "../db/tianwang-source-store.js";

const text = "第七百四十二章 完整的原文正文。";
const calls = new Map<string, number>();
const written = new Map<string, string>();
const hashes = new Map<string, string>();
let active = 0, peak = 0, endpoint = "";
const server = createServer(async (request, response) => {
  const key = new URL(request.url!, "http://localhost").pathname;
  const callKey = `${request.method} ${key}`;
  const count = (calls.get(callKey) ?? 0) + 1;
  calls.set(callKey, count);
  response.setHeader("x-amz-request-id", "storage-probe-request");
  if (key.includes("denied") || (key.includes("throttled") && request.method !== "HEAD" && count < (key.includes("persistent") ? 8 : 5))) {
    const denied = key.includes("denied");
    response.writeHead(denied ? 403 : 429, { "Content-Type": "application/xml" });
    response.end(`<Error><Code>${denied ? "AccessDenied" : "TooManyRequests"}</Code><Message>${denied ? "Access Denied" : "Please reduce your request rate"}</Message></Error>`);
    return;
  }
  if (key.includes("missing")) {
    response.writeHead(404, { "Content-Type": "application/xml" });
    response.end("<Error><Code>NoSuchKey</Code><Message>The specified key does not exist</Message></Error>");
    return;
  }
  if (request.method === "HEAD") {
    if (!written.has(key)) response.writeHead(404);
    else response.setHeader("x-amz-meta-write-sha256", hashes.get(key)!);
    response.end(); return;
  }
  if (request.method === "PUT") {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    written.set(key, Buffer.concat(chunks).toString("utf-8"));
    hashes.set(key, String(request.headers["x-amz-meta-write-sha256"]));
    response.end();
    return;
  }
  if (key.includes("interrupted") && count < 3) {
    response.writeHead(200, { "Content-Length": Buffer.byteLength(text) });
    response.write(text.slice(0, 2));
    setTimeout(() => response.destroy(), 10);
    return;
  }
  active += 1; peak = Math.max(peak, active);
  await new Promise(resolve => setTimeout(resolve, 10));
  response.end(written.get(key) ?? text);
  active -= 1;
});

beforeAll(async () => {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
beforeEach(() => {
  calls.clear(); written.clear(); hashes.clear(); active = 0; peak = 0;
  vi.stubEnv("SKOOB_S3_ENDPOINT", endpoint);
  vi.stubEnv("SKOOB_S3_ACCESS_KEY", "test-key");
  vi.stubEnv("SKOOB_S3_SECRET_KEY", "test-secret");
  __resetS3ForTest();
});
afterEach(() => { getS3()?.destroy(); __setS3ForTest(null); vi.unstubAllEnvs(); });
afterAll(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });

describe("母本存储真实 HTTP 故障恢复", () => {
  it("即使调用者一次启动 80 次读取，共享队列也限制在 5 个请求内", async () => {
    const values = await Promise.all(Array.from({ length: 80 }, (_, i) => readAnalysisFile("probe", `chapters/parallel-${i}.md`)));
    expect(values).toEqual(Array(80).fill(text));
    expect(peak).toBeLessThanOrEqual(5);
  });
  it("429 自动退避到第五次，读取完整原文", async () => {
    await expect(readAnalysisFile("probe", "chapters/throttled.md")).resolves.toBe(text);
    expect([...calls.values()]).toEqual([5]);
  });
  it("写入时的 429 只重试当前对象，正文不会丢失", async () => {
    await putAnalysisFile("probe", "chapters/throttled-write.md", text);
    expect([...calls].filter(([key]) => key.startsWith("PUT ")).map(([, count]) => count)).toEqual([5]);
    expect([...written.values()]).toEqual([text]);
  });
  it("SDK 重试预算耗尽后继续排队，第八次读取成功仍返回完整正文", async () => {
    await expect(readAnalysisFile("probe", "chapters/throttled-persistent.md")).resolves.toBe(text);
    expect([...calls.values()]).toEqual([8]);
  }, 60_000);
  it("不可变原件的二进制读取也经过限流队列，保留原始字节", async () => {
    expect(Buffer.from(await readSourceOriginal("probe", "original.txt")).toString("utf-8")).toBe(text);
  });
  it("用户取消后停止限流重试，不遗留占用队列的请求", async () => {
    const cancelled = new AbortController();
    const pending = withSourceStoreSignal(cancelled.signal, () => readAnalysisFile("probe", "chapters/throttled-persistent.md"));
    const rejected = expect(pending).rejects.toThrow("user_cancelled");
    await new Promise(resolve => setTimeout(resolve, 50)); cancelled.abort(new Error("user_cancelled"));
    await rejected;
    const count = [...calls.values()][0]; await new Promise(resolve => setTimeout(resolve, 50));
    expect([...calls.values()][0]).toBe(count);
    await expect(readAnalysisFile("probe", "chapters/after-cancellation.md")).resolves.toBe(text);
  });
  it("十次并发写入和完成后重复提交只写一个对象", async () => {
    await Promise.all(Array.from({ length: 10 }, () => putAnalysisFile("probe", "chapters/idempotent.md", text)));
    await putAnalysisFile("probe", "chapters/idempotent.md", text);
    expect([...calls].filter(([key]) => key.startsWith("PUT ")).map(([, count]) => count)).toEqual([1]);
    expect([...written.values()]).toEqual([text]);
  });
  it("正文读到一半断开，重新读取同一章直到拿到完整正文", async () => {
    await expect(readAnalysisFile("probe", "chapters/interrupted.md")).resolves.toBe(text);
    expect([...calls.values()]).toEqual([3]);
  });
  it("403 不盲目重试，报告原始错误码、HTTP 状态、对象和请求 ID", async () => {
    await expect(readAnalysisFile("probe", "chapters/denied.md")).rejects.toThrow(/GetObject.*AccessDenied.*HTTP 403.*storage-probe-request/);
    expect([...calls.values()]).toEqual([1]);
  });
  it("写入前检查权限失败时报告真实 HeadObject 403，且不再发 PUT", async () => {
    await expect(putAnalysisFile("probe", "chapters/denied-write.md", text)).rejects.toThrow(/HeadObject.*HTTP 403.*storage-probe-request/);
    expect([...calls.values()]).toEqual([1]); expect(written.size).toBe(0);
  });
  it("真实 NoSuchKey 才表示对象不存在", async () => {
    await expect(readAnalysisFile("probe", "chapters/missing.md")).resolves.toBeNull();
    expect([...calls.values()]).toEqual([1]);
  });
});
