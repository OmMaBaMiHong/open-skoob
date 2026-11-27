/**
 * 母本存储 —— 溯源链 `智能体 → evidenceRef → 原文片段` 的最后一跳。
 *
 * 母本上了平台，"平台不持有原文"这条防线就没了，红线移到**访问控制**：
 *   1. 只读 evidenceRef 圈定的那一段，不是整章；
 *   2. maxChars 由调用方按套餐传（会员 4000 / API 客户按配额）；
 *   3. 母本换版本（哈希对不上）宁可不给，也不给错位的内容。
 * 这三条在这里逐条锁住。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  uploadSource, readEvidence, hasSource, sourcePrefix, sha256,
  isSourceStoreEnabled, __setS3ForTest, readSourceManifest, readSourceObjectText, putSourceObject,
  withSourceStoreSignal,
} from "../db/source-store.js";

const CHAPTER = "第一章 醒来\n\n郑吒睁开眼。" + "正文内容".repeat(50);

/** 假 S3：记录写入、按 key 回读。 */
function fakeS3(store = new Map<string, string>()) {
  const sent: Array<{ type: string; Key?: string }> = [];
  return {
    store, sent,
    send: vi.fn(async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
      const type = cmd.constructor.name;
      const Key = cmd.input.Key as string | undefined;
      sent.push({ type, Key });
      if (type === "PutObjectCommand") {
        store.set(Key!, String(cmd.input.Body));
        return {};
      }
      if (type === "HeadObjectCommand") {
        if (!store.has(Key!)) throw Object.assign(new Error("NotFound"), { name: "NotFound" });
        return {};
      }
      if (type === "GetObjectCommand") {
        if (!store.has(Key!)) throw Object.assign(new Error("NoSuchKey"), { name: "NoSuchKey" });
        return { Body: { transformToString: async () => store.get(Key!)!, transformToByteArray: async () => new TextEncoder().encode(store.get(Key!)!) } };
      }
      return {};
    }),
  };
}

afterEach(() => { __setS3ForTest(null); vi.restoreAllMocks(); });

describe("未配置 S3 时安全降级", () => {
  beforeEach(() => { __setS3ForTest(null); });

  it("isSourceStoreEnabled=false，前端据此隐藏母本相关入口", () => {
    expect(isSourceStoreEnabled()).toBe(false);
  });

  it("上传/读取返回 null 而不是抛错 —— 不能连累主链路", async () => {
    await expect(uploadSource({ slug: "s", sourceRevision: "r", chapters: [] })).resolves.toBeNull();
    await expect(readEvidence({
      slug: "s", sourceRevision: "r", sourcePath: "c.md",
      startOffset: 0, endOffset: 1, maxChars: 100,
    })).resolves.toBeNull();
    await expect(hasSource("s", "r")).resolves.toBe(false);
  });
});

describe("sourcePrefix —— 按版本分目录", () => {
  it("换版本不覆盖旧的（旧 evidenceRefs 仍能对上原来那一版）", () => {
    expect(sourcePrefix("wuxian-kongbu", "rev1")).toBe("wuxian-kongbu/rev1/");
    expect(sourcePrefix("wuxian-kongbu", "rev2")).toBe("wuxian-kongbu/rev2/");
  });
});

describe("uploadSource", () => {
  it("an accepted background job outlives its request but still observes executor cancellation", async () => {
    __setS3ForTest(fakeS3(new Map([["book/chapter.md", CHAPTER]])) as never);
    const request = new AbortController(); const executor = new AbortController();
    await withSourceStoreSignal(request.signal, () => withSourceStoreSignal(executor.signal, async () => {
      request.abort(new Error("request_finished"));
      await expect(readSourceObjectText("book/chapter.md")).resolves.toBe(CHAPTER);
      executor.abort(new Error("executor_stopped"));
      await expect(readSourceObjectText("book/chapter.md")).rejects.toThrow("executor_stopped");
    }, false));
  });
  it("queues concurrent reads across books and waits beyond an exhausted SDK throttle budget", async () => {
    let active = 0, peak = 0, attempts = 0;
    __setS3ForTest({ send: async () => {
      active++; peak = Math.max(peak, active);
      try {
        await new Promise<void>(resolve => setTimeout(resolve, 10));
        if (++attempts <= 12) throw Object.assign(new Error("Please reduce your request rate"), { name: "TooManyRequests", $metadata: { httpStatusCode: 429, attempts: 5 } });
        return { Body: { transformToString: async () => CHAPTER, transformToByteArray: async () => new TextEncoder().encode(CHAPTER) } };
      } finally { active--; }
    } } as never);
    const result = await Promise.all(Array.from({ length: 20 }, (_, i) => readSourceObjectText(`book-${i}/chapter.md`)));
    expect(result).toEqual(Array(20).fill(CHAPTER));
    expect(peak).toBeLessThanOrEqual(5);
  });
  it("deduplicates identical concurrent writes and retains already committed chapters on retry", async () => {
    const objects = new Map<string, { hash: string; content: string }>(); let writes = 0;
    __setS3ForTest({ send: async (cmd: any) => {
      const key = cmd.input.Key;
      if (cmd.constructor.name === "HeadObjectCommand") {
        const object = objects.get(key);
        if (!object) throw Object.assign(new Error("NotFound"), { name: "NotFound" });
        return { Metadata: { "write-sha256": object.hash } };
      }
      if (cmd.constructor.name === "PutObjectCommand") {
        await new Promise(resolve => setImmediate(resolve)); writes++;
        objects.set(key, { content: cmd.input.Body, hash: cmd.input.Metadata["write-sha256"] });
      }
      return {};
    } } as never);
    await Promise.all(Array.from({ length: 10 }, () => putSourceObject("book/version/chapter.md", CHAPTER, "text/plain")));
    await putSourceObject("book/version/chapter.md", CHAPTER, "text/plain");
    expect(writes).toBe(1); expect(objects.get("book/version/chapter.md")?.content).toBe(CHAPTER);
    await Promise.all(["A", "B", "A"].map(content => putSourceObject("book/version/chapter.md", content, "text/plain")));
    expect(writes).toBe(4); expect(objects.get("book/version/chapter.md")?.content).toBe("A");
  });
  it("清单读取失败保留原始存储错误，不能冒充清单不存在", async () => {
    const error = Object.assign(new Error("Access Denied"), { name: "AccessDenied", $metadata: { httpStatusCode: 403, requestId: "manifest-request" } });
    __setS3ForTest({ send: async () => { throw error; } } as never);
    await expect(readSourceManifest("demo", "rev1")).rejects.toThrow(/AccessDenied.*HTTP 403.*manifest-request/);
  });
  it("逐章上传并写清单，含每章 sha256（对端据此验母本未被篡改）", async () => {
    const s3 = fakeS3();
    __setS3ForTest(s3 as never);
    const r = await uploadSource({
      slug: "demo", sourceRevision: "rev1",
      chapters: [
        { path: "chapters/0001.md", content: CHAPTER },
        { path: "chapters/0002.md", content: "第二章" },
      ],
    });
    expect(r?.chapters).toBe(2);
    expect(r?.blobKey).toBe("s3://skoob-sources/demo/rev1/");
    expect(r?.digests["chapters/0001.md"]).toBe(sha256(CHAPTER));

    const manifest = JSON.parse(s3.store.get("demo/rev1/manifest.json")!) as {
      chapters: string[]; digests: Record<string, string>;
    };
    expect(manifest.chapters).toEqual(["chapters/0001.md", "chapters/0002.md"]);
    expect(Object.keys(manifest.digests)).toHaveLength(2);
  });
});

describe("readEvidence —— 三重约束", () => {
  async function seeded() {
    const s3 = fakeS3();
    __setS3ForTest(s3 as never);
    await uploadSource({
      slug: "demo", sourceRevision: "rev1",
      chapters: [{ path: "chapters/0001.md", content: CHAPTER }],
    });
    return s3;
  }

  it("只读 evidenceRef 圈定的那一段，不是整章", async () => {
    await seeded();
    const r = await readEvidence({
      slug: "demo", sourceRevision: "rev1", sourcePath: "chapters/0001.md",
      startOffset: 0, endOffset: 8, contentSha256: sha256(CHAPTER), maxChars: 4000,
    });
    expect(r?.text).toBe(CHAPTER.slice(0, 8));
    expect(r!.text.length).toBeLessThan(CHAPTER.length);
  });

  it("maxChars 是配额闸门，超出即截断并标记", async () => {
    await seeded();
    const r = await readEvidence({
      slug: "demo", sourceRevision: "rev1", sourcePath: "chapters/0001.md",
      startOffset: 0, endOffset: 500, contentSha256: sha256(CHAPTER), maxChars: 10,
    });
    expect(r?.text).toHaveLength(10);
    expect(r?.truncated).toBe(true);
  });

  it("母本换了版本（哈希对不上）→ 拒绝返回，不给错位内容", async () => {
    await seeded();
    const r = await readEvidence({
      slug: "demo", sourceRevision: "rev1", sourcePath: "chapters/0001.md",
      startOffset: 0, endOffset: 20, contentSha256: "对不上的哈希", maxChars: 4000,
    });
    expect(r).toBeNull();
  });

  it("不传哈希时不做校验（兼容早期没记哈希的引用）", async () => {
    await seeded();
    const r = await readEvidence({
      slug: "demo", sourceRevision: "rev1", sourcePath: "chapters/0001.md",
      startOffset: 0, endOffset: 5, maxChars: 4000,
    });
    expect(r?.text).toBe(CHAPTER.slice(0, 5));
  });

  it("偏移越界被夹住，不抛错", async () => {
    await seeded();
    const r = await readEvidence({
      slug: "demo", sourceRevision: "rev1", sourcePath: "chapters/0001.md",
      startOffset: -10, endOffset: 999_999, contentSha256: sha256(CHAPTER), maxChars: 4000,
    });
    expect(r?.text).toBe(CHAPTER);
  });

  it("母本不在库里 → null（调用方据此回「母本未入库」而不是抛错）", async () => {
    await seeded();
    const r = await readEvidence({
      slug: "demo", sourceRevision: "rev1", sourcePath: "chapters/9999.md",
      startOffset: 0, endOffset: 10, maxChars: 4000,
    });
    expect(r).toBeNull();
  });
});

describe("hasSource", () => {
  it("存在性检查故障不能冒充母本没入库", async () => {
    const error = Object.assign(new Error("Access Denied"), { name: "AccessDenied", $metadata: { httpStatusCode: 403, requestId: "head-request" } });
    __setS3ForTest({ send: async () => { throw error; } } as never);
    await expect(hasSource("demo", "rev1")).rejects.toThrow(/HeadObject.*AccessDenied.*HTTP 403.*head-request/);
  });
  it("按 manifest 判断母本是否入库", async () => {
    const s3 = fakeS3();
    __setS3ForTest(s3 as never);
    await uploadSource({ slug: "demo", sourceRevision: "rev1", chapters: [{ path: "c.md", content: "x" }] });
    await expect(hasSource("demo", "rev1")).resolves.toBe(true);
    await expect(hasSource("demo", "rev2")).resolves.toBe(false);
  });
});

describe("空 sourceRevision 降级", () => {
  /**
   * 拆书刚发起、索引还没落库时，视图层拿到的 revision 是空串。空串拼出的
   * `slug//manifest.json` 是 MinIO 拒收的非法键（XMinioInvalidObjectName），
   * 一旦真的发请求就会把拆书详情页整个顶崩——空 revision 必须在读侧按
   * 「未入库」降级、在写侧直接拒绝，且全程不发任何存储请求。
   */
  it("读清单/存在性检查按未入库降级，不向对象存储发请求", async () => {
    const s3 = fakeS3();
    __setS3ForTest(s3 as never);
    await expect(readSourceManifest("demo", "")).resolves.toBeNull();
    await expect(hasSource("demo", "")).resolves.toBe(false);
    expect(s3.sent).toEqual([]);
  });

  it("上传空 revision 直接拒绝，不产生 slug// 非法对象键", async () => {
    const s3 = fakeS3();
    __setS3ForTest(s3 as never);
    await expect(uploadSource({ slug: "demo", sourceRevision: "", chapters: [{ path: "c.md", content: "x" }] }))
      .rejects.toThrow(/sourceRevision/);
    expect(s3.sent).toEqual([]);
  });
});
