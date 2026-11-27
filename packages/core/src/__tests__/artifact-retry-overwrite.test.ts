/**
 * 重试时覆盖上一次尝试的半成品产物。
 *
 * 回归（2026-08-29）：拆书跑到第 32 批时优雅重启，那一步已经写完产物但还没
 * 记下 `step.output-written`。重试时模型输出不可能与上次逐字相同，于是每次都撞
 * 「Artifact ... already exists with different content」——该步骤被永久毒死，
 * 重试三次全部同样报错，整本书的拆解就此卡住。
 *
 * 产物不可变保护的是**已确认输出**（那条路径走复用，根本不会重新执行）；
 * 未确认的残留是半成品，重试时就该覆盖。
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArtifactStore } from "../workflow/artifact-store.js";
import { __setS3ForTest } from "../db/source-store.js";
import { fakeS3 } from "./helpers/fake-s3.js";

/*
 * 工作流 id 每次跑都换：产物现在存在**共享的**对象存储里，不再是每个用例一个
 * 临时目录。id 写死的话上一轮留下的产物会跟这一轮撞——
 * "already exists with different content"，而看起来像是不可变保护误伤。
 */
let WF_ID = "";
beforeEach(() => { WF_ID = `test-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`; });

let root: string;
let store: ArtifactStore;

/** 每个用例现取：WF_ID 在 beforeEach 才定下来。 */
const base = () => ({
  workflowId: `${WF_ID}-wf-1`,
  stepId: "batch-0032",
  artifactId: "batch-0032",
  kind: "chapter-cards",
  schemaVersion: 1,
  relativePath: "cards.json",
});

beforeEach(() => {
  // 产物要走对象存储：注入内存 fake，单测不依赖本机 MinIO。
  __setS3ForTest(fakeS3() as never);
  root = mkdtempSync(join(tmpdir(), "artifact-retry-"));
  store = new ArtifactStore(root);
});
afterEach(() => {
  __setS3ForTest(null);
  rmSync(root, { recursive: true, force: true });
});

describe("ArtifactStore.overwrite", () => {
  it("不带 overwrite 且内容不同 → 拒绝（保护已确认输出）", async () => {
    await store.write({ ...base(), content: '{"v":1}' });
    await expect(store.write({ ...base(), content: '{"v":2}' }))
      .rejects.toThrow(/already exists with different content/);
  });

  it("带 overwrite → 覆盖成功，这是重试能过去的关键", async () => {
    await store.write({ ...base(), content: '{"v":1}' });
    const ref = await store.write({ ...base(), content: '{"v":2}', overwrite: true });
    expect(ref.size).toBe(Buffer.byteLength('{"v":2}'));
    expect(await store.verify(ref)).toBe(true);
  });

  it("内容完全相同 → 直接返回，不需要 overwrite（幂等重跑）", async () => {
    const first = await store.write({ ...base(), content: '{"v":1}' });
    const again = await store.write({ ...base(), content: '{"v":1}' });
    expect(again.sha256).toBe(first.sha256);
  });

  it("覆盖后旧内容的引用不再校验通过 —— 不留下悬空指纹", async () => {
    const old = await store.write({ ...base(), content: '{"v":1}' });
    await store.write({ ...base(), content: '{"v":2}', overwrite: true });
    expect(await store.verify(old)).toBe(false);
  });

  it("覆盖成更短的内容也正确（size 一并更新）", async () => {
    await store.write({ ...base(), content: '{"long":"aaaaaaaaaaaaaaaa"}' });
    const ref = await store.write({ ...base(), content: "{}", overwrite: true });
    expect(ref.size).toBe(2);
    expect(await store.verify(ref)).toBe(true);
  });
});

/**
 * harness 的注入规则：只有重试才放开覆盖。
 *
 * 第一次尝试时不该存在同名产物——真撞上了是异常，必须报出来，
 * 而不是被「重试可覆盖」顺手掩盖。
 */
describe("harness 的覆盖注入", () => {
  /** 与 harness 的 retryArtifactWriter 同规则。 */
  function retryWriter(writer: ArtifactStore, attempt: number) {
    if (attempt <= 1) return writer;
    return {
      write: (r: Parameters<ArtifactStore["write"]>[0]) => writer.write({ ...r, overwrite: true }),
      verify: (a: Parameters<ArtifactStore["verify"]>[0]) => writer.verify(a),
    };
  }

  it("第 1 次尝试不放开 —— 撞名仍然报错", async () => {
    await store.write({ ...base(), content: '{"v":1}' });
    const w = retryWriter(store, 1);
    await expect(w.write({ ...base(), content: '{"v":2}' }))
      .rejects.toThrow(/already exists with different content/);
  });

  it("第 2 次及以后放开 —— 半成品被覆盖，步骤能继续", async () => {
    await store.write({ ...base(), content: '{"v":1}' });
    const ref = await retryWriter(store, 2).write({ ...base(), content: '{"v":2}' });
    expect(await store.verify(ref)).toBe(true);
  });

  it("第 4 次尝试同样放开（重试次数用尽前每次都要能过）", async () => {
    await store.write({ ...base(), content: '{"v":1}' });
    const ref = await retryWriter(store, 4).write({ ...base(), content: '{"v":4}' });
    expect(await store.verify(ref)).toBe(true);
  });

  it("第 1 次尝试写新产物照常成功", async () => {
    const ref = await retryWriter(store, 1).write({ ...base(), content: '{"v":1}' });
    expect(await store.verify(ref)).toBe(true);
  });
});
