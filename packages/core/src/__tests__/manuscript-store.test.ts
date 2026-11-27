/**
 * 书稿备份 —— 用户核心产出的保护。
 *
 * `books/<id>/` 是用户写出来的东西，此前只存在本地磁盘，换机器/误删就没了。
 * 两条关键行为：
 *   1. **内容没变就跳过** —— 写作中会频繁触发，每次都传会把快照位占满，
 *      真需要回滚时反而没有历史可选；
 *   2. **指纹与文件顺序无关** —— 目录遍历顺序变了不该产生"新版本"。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  snapshotManuscript, listSnapshots, restoreSnapshot, manuscriptDigest,
  manuscriptPrefix, latestDigest, type ManuscriptFile,
} from "../db/manuscript-store.js";
import { __setS3ForTest } from "../db/source-store.js";

const FILES: ManuscriptFile[] = [
  { path: "book.json", content: '{"title":"示例"}' },
  { path: "chapters/0001.md", content: "第一章正文" },
  { path: "story/outline/story_frame.md", content: "主题…" },
];

/** 假 S3：按 key 存取，支持前缀列举。 */
function fakeS3(store = new Map<string, string>()) {
  return {
    store,
    send: vi.fn(async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
      const type = cmd.constructor.name;
      const Key = cmd.input.Key as string | undefined;
      if (type === "PutObjectCommand") { store.set(Key!, String(cmd.input.Body)); return {}; }
      if (type === "GetObjectCommand") {
        if (!store.has(Key!)) throw new Error("NoSuchKey");
        return { Body: { transformToString: async () => store.get(Key!)! } };
      }
      if (type === "ListObjectsV2Command") {
        const prefix = String(cmd.input.Prefix ?? "");
        const keys = [...store.keys()].filter((k) => k.startsWith(prefix));
        if (cmd.input.Delimiter) {
          const dirs = new Set(
            keys.map((k) => k.slice(prefix.length).split("/")[0]).filter(Boolean),
          );
          return { CommonPrefixes: [...dirs].map((d) => ({ Prefix: `${prefix}${d}/` })) };
        }
        return { Contents: keys.map((k) => ({ Key: k })) };
      }
      if (type === "DeleteObjectsCommand") {
        const objs = (cmd.input.Delete as { Objects: Array<{ Key: string }> }).Objects;
        for (const o of objs) store.delete(o.Key);
        return {};
      }
      return {};
    }),
  };
}

afterEach(() => { __setS3ForTest(null); vi.restoreAllMocks(); });

describe("manuscriptDigest", () => {
  it("与文件顺序无关 —— 目录遍历顺序变了不该算作新版本", () => {
    const a = manuscriptDigest(FILES);
    const b = manuscriptDigest([...FILES].reverse());
    expect(a).toBe(b);
  });

  it("内容变了指纹就变", () => {
    const changed = [{ ...FILES[0]! }, { ...FILES[1]!, content: "改过的正文" }, FILES[2]!];
    expect(manuscriptDigest(changed)).not.toBe(manuscriptDigest(FILES));
  });

  it("路径变了指纹也变（改名算改动）", () => {
    const renamed = [{ ...FILES[0]!, path: "book2.json" }, FILES[1]!, FILES[2]!];
    expect(manuscriptDigest(renamed)).not.toBe(manuscriptDigest(FILES));
  });
});

describe("未配置对象存储", () => {
  beforeEach(() => { __setS3ForTest(null); });
  it("备份返回 null，不抛 —— 写书永远优先", async () => {
    await expect(snapshotManuscript({ bookId: "b", files: FILES })).resolves.toBeNull();
    await expect(listSnapshots("b")).resolves.toEqual([]);
    await expect(latestDigest("b")).resolves.toBeNull();
  });
});

describe("snapshotManuscript", () => {
  it("写入全部文件 + manifest", async () => {
    const s3 = fakeS3();
    __setS3ForTest(s3 as never);
    const r = await snapshotManuscript({ bookId: "demo", files: FILES, stamp: "T1" });
    expect(r?.files).toBe(3);
    expect(r?.key).toContain("manuscripts/demo/T1/");

    const prefix = manuscriptPrefix("demo", "T1");
    expect(s3.store.has(`${prefix}chapters/0001.md`)).toBe(true);
    const manifest = JSON.parse(s3.store.get(`${prefix}manifest.json`)!) as {
      files: string[]; digest: string;
    };
    expect(manifest.files).toHaveLength(3);
    expect(manifest.digest).toBe(manuscriptDigest(FILES));
  });

  it("内容未变 → 跳过，不产生第二份快照", async () => {
    const s3 = fakeS3();
    __setS3ForTest(s3 as never);
    await snapshotManuscript({ bookId: "demo", files: FILES, stamp: "T1" });
    const second = await snapshotManuscript({ bookId: "demo", files: FILES, stamp: "T2" });
    expect(second).toBeNull();
    expect(await listSnapshots("demo")).toEqual(["T1"]);
  });

  it("内容变了 → 产生新快照，旧的保留", async () => {
    const s3 = fakeS3();
    __setS3ForTest(s3 as never);
    await snapshotManuscript({ bookId: "demo", files: FILES, stamp: "T1" });
    const changed = [...FILES, { path: "chapters/0002.md", content: "第二章" }];
    const r = await snapshotManuscript({ bookId: "demo", files: changed, stamp: "T2" });
    expect(r?.files).toBe(4);
    expect(await listSnapshots("demo")).toEqual(["T2", "T1"]);   // 新→旧
  });

  it("空文件列表 → 不传", async () => {
    const s3 = fakeS3();
    __setS3ForTest(s3 as never);
    await expect(snapshotManuscript({ bookId: "demo", files: [] })).resolves.toBeNull();
    expect(s3.store.size).toBe(0);
  });

  it("超出保留数的旧快照被清掉 —— 长篇写下来不会攒出成百上千份", async () => {
    const s3 = fakeS3();
    __setS3ForTest(s3 as never);
    for (let i = 1; i <= 12; i += 1) {
      await snapshotManuscript({
        bookId: "demo",
        files: [{ path: "chapters/0001.md", content: `第 ${i} 版` }],
        stamp: `T${String(i).padStart(2, "0")}`,
      });
    }
    // 清理是后台异步的（备份不该等它），让微任务队列跑完再断言。
    await new Promise((r) => setTimeout(r, 10));
    const snaps = await listSnapshots("demo");
    expect(snaps).toHaveLength(10);
    expect(snaps[0]).toBe("T12");           // 最新在前
    expect(snaps).not.toContain("T01");     // 最老的被清掉
    expect(snaps).not.toContain("T02");
  });
});

describe("restoreSnapshot", () => {
  it("按 manifest 取回全部文件（跨设备恢复）", async () => {
    const s3 = fakeS3();
    __setS3ForTest(s3 as never);
    await snapshotManuscript({ bookId: "demo", files: FILES, stamp: "T1" });
    const restored = await restoreSnapshot("demo", "T1");
    expect(restored).toHaveLength(3);
    expect(restored.find((f) => f.path === "chapters/0001.md")?.content).toBe("第一章正文");
  });

  it("快照不存在 → 空数组，不抛", async () => {
    const s3 = fakeS3();
    __setS3ForTest(s3 as never);
    await expect(restoreSnapshot("demo", "不存在")).resolves.toEqual([]);
  });
});
