import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  acquireAndIngestTianwangSource,
  acquireTianwangSource,
  type TianwangFetch,
} from "../tianwang/source-library/acquisition.js";
import {
  createGutendexSourceProvider,
  rankTianwangSourceCandidates,
  type TianwangSourceCandidate,
} from "../tianwang/source-library/provider.js";
import { FakeUploadStore } from "./helpers/fake-upload-store.js";

const roots: string[] = [];

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "tianwang-acquire-"));
  roots.push(root);
  return root;
}

const publicResolver = async () => [{ address: "93.184.216.34", family: 4 }] as const;

describe("Tianwang online source acquisition", () => {
  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it("ranks an equivalent strict UTF-8 edition above GB18030 without promoting metadata-only results", () => {
    const candidates: TianwangSourceCandidate[] = [
      {
        id: "metadata",
        providerId: "catalog",
        title: "神秘复苏",
        author: "佛前献花",
        sourceUrl: "https://catalog.example/mystery",
        availability: "metadata_only",
        rightsBasis: "unknown",
        declaredEncoding: "utf-8",
        completeness: 1,
      },
      {
        id: "gb",
        providerId: "authorized",
        title: "神秘复苏",
        author: "佛前献花",
        sourceUrl: "https://downloads.example/mystery-gb.txt",
        availability: "downloadable",
        rightsBasis: "user_authorized",
        declaredEncoding: "gb18030",
        completeness: 1,
      },
      {
        id: "utf8",
        providerId: "authorized",
        title: "神秘复苏",
        author: "佛前献花",
        sourceUrl: "https://downloads.example/mystery-utf8.txt",
        availability: "downloadable",
        rightsBasis: "user_authorized",
        declaredEncoding: "utf-8",
        completeness: 1,
      },
    ];

    expect(rankTianwangSourceCandidates(candidates).map((candidate) => candidate.id)).toEqual(["utf8", "gb", "metadata"]);
  });

  it("streams an authorized download through the resumable upload store", async () => {
    const projectRoot = await temporaryRoot();
    const bytes = Buffer.from("第一章 雨夜\n林簿进城。\n第二章 玄镜\n镜中有人。\n", "utf-8");
    const candidate: TianwangSourceCandidate = {
      id: "edition-1",
      providerId: "authorized",
      title: "雨城失忆录",
      author: "测试作者",
      sourceUrl: "https://downloads.example/rain-city.txt",
      availability: "downloadable",
      rightsBasis: "user_authorized",
      declaredEncoding: "utf-8",
      completeness: 1,
    };
    const fetch = vi.fn<TianwangFetch>(async () => new Response(bytes, {
      status: 200,
      headers: { "content-length": String(bytes.length), "content-type": "text/plain; charset=utf-8" },
    }));
    const store = new FakeUploadStore(() => "online-upload");

    const result = await acquireTianwangSource({
      store,
      candidate,
      partSize: 16,
      fetch,
      resolveHost: publicResolver,
    });

    expect(fetch).toHaveBeenCalledWith(candidate.sourceUrl, expect.objectContaining({ redirect: "manual" }));
    expect(result.original).toMatchObject({ sourceId: "edition-1", byteLength: bytes.length });
    expect(result.declaredEncoding).toBe("utf-8");
    expect(store.assembled.get(result.original.sourceId)).toEqual(bytes);
  });

  it("normalizes an authorized GB18030 download to canonical UTF-8 before returning", async () => {
    const projectRoot = await temporaryRoot();
    const bytes = Buffer.from(
      "b5dad2bbd5c220d3ead2b90ac1d6d6d0d3d0beb5a1a30ab5dab6fed5c220d0febeb50abeb5d6d0d3d0c8cba1a30a",
      "hex",
    );
    const fetch = vi.fn<TianwangFetch>(async () => new Response(bytes, {
      status: 200,
      headers: { "content-length": String(bytes.length), "content-type": "text/plain" },
    }));
    const store = new FakeUploadStore(() => "gb-download");
    /*
     * 母本不再往磁盘铺目录——正文进对象存储、登记进 PG，写哪由注入的 writer
     * 决定。用例因此断言「writer 收到了什么」，而不是「磁盘上出现了什么」。
     */
    const written = new Map<string, string>();
    const writer = {
      putOriginal: async () => undefined,
      putCanonical: async (text: string) => { written.set("canonical", text); },
      putAnalysisFile: async (p: string, c: string) => { written.set(p, c); },
      register: async () => undefined,
    };

    const result = await acquireAndIngestTianwangSource({
      writer,
      store,
      candidate: {
        ...downloadableCandidate(),
        declaredEncoding: "unknown",
      },
      fetch,
      resolveHost: publicResolver,
    });

    expect(result.ingested).toMatchObject({ sourceEncoding: "gb18030", normalizedEncoding: "utf-8" });
    // GB18030 的字节被识别、解码、归一成 UTF-8 之后才交给存储层。
    expect(written.get("canonical")).toContain("第一章");
    // 分章也是在归一之后做的：章名带中文说明解码那一步没走歪。
    expect(written.get("chapters/0001_第一章-雨夜.md")).toContain("林中有镜");
    expect([...written.keys()]).toEqual(expect.arrayContaining([
      "canonical", "chapters/index.json", "book.json", "story/outline/volume_map.md",
    ]));
  });

  it("rejects a private redirect before fetching its body", async () => {
    const projectRoot = await temporaryRoot();
    const candidate: TianwangSourceCandidate = {
      id: "edition-1",
      providerId: "authorized",
      title: "雨城失忆录",
      author: "测试作者",
      sourceUrl: "https://downloads.example/rain-city.txt",
      availability: "downloadable",
      rightsBasis: "user_authorized",
      declaredEncoding: "utf-8",
      completeness: 1,
    };
    const fetch = vi.fn<TianwangFetch>(async () => new Response(null, {
      status: 302,
      headers: { location: "http://127.0.0.1/private.txt" },
    }));
    const store = new FakeUploadStore(() => "redirect-upload");

    await expect(acquireTianwangSource({
      store,
      candidate,
      fetch,
      resolveHost: publicResolver,
    })).rejects.toThrow(/https|private|redirect/i);
  });

  it("continues a persisted download with an HTTP range after process restart", async () => {
    const projectRoot = await temporaryRoot();
    const bytes = Buffer.from("第一章 雨夜\n林簿进城。\n第二章 玄镜\n镜中有人。\n", "utf-8");
    const partSize = 16;
    const store = new FakeUploadStore(() => "resumed-upload");
    const upload = await store.create({
      sourceId: "edition-1",
      title: "雨城失忆录",
      author: "测试作者",
      fileName: "rain-city.txt",
      byteLength: bytes.length,
      partSize,
    });
    await store.writePart(upload.id, {
      partNumber: 0,
      start: 0,
      endExclusive: partSize,
      total: bytes.length,
      bytes: bytes.subarray(0, partSize),
      sha256: sha256(bytes.subarray(0, partSize)),
    });

    /* 「重启后接着传」在这里体现为**同一份存储、重新按 uploadId 取**：
       要验的是续传逻辑（发 Range、只补缺的那几片），不是存储本身能不能持久化
       —— 那一半由 upload-store.test.ts 打真库真对象存储钉死。 */
    const reopened = store;
    const fetch = vi.fn<TianwangFetch>(async (_url, init) => {
      expect(init?.headers).toMatchObject({ Range: `bytes=${partSize}-` });
      return new Response(bytes.subarray(partSize), {
        status: 206,
        headers: {
          "content-length": String(bytes.length - partSize),
          "content-range": `bytes ${partSize}-${bytes.length - 1}/${bytes.length}`,
          "content-type": "text/plain; charset=utf-8",
        },
      });
    });

    const result = await acquireTianwangSource({
      store: reopened,
      uploadId: upload.id,
      candidate: downloadableCandidate(),
      partSize,
      fetch,
      resolveHost: publicResolver,
    });

    expect(result.original.sha256).toBe(sha256(bytes));
    expect(store.assembled.get(result.original.sourceId)).toEqual(bytes);
  });

  it("revalidates persisted parts when a server ignores a range request", async () => {
    const projectRoot = await temporaryRoot();
    const bytes = Buffer.from("第一章 雨夜\n林簿进城。\n第二章 玄镜\n镜中有人。\n", "utf-8");
    const partSize = 16;
    const store = new FakeUploadStore(() => "range-ignored");
    const upload = await store.create({
      sourceId: "edition-1",
      title: "雨城失忆录",
      author: "测试作者",
      fileName: "rain-city.txt",
      byteLength: bytes.length,
      partSize,
    });
    await store.writePart(upload.id, {
      partNumber: 0,
      start: 0,
      endExclusive: partSize,
      total: bytes.length,
      bytes: bytes.subarray(0, partSize),
      sha256: sha256(bytes.subarray(0, partSize)),
    });

    const fetch = vi.fn<TianwangFetch>(async () => new Response(bytes, {
      status: 200,
      headers: { "content-length": String(bytes.length), "content-type": "text/plain; charset=utf-8" },
    }));
    const result = await acquireTianwangSource({
      store,
      uploadId: upload.id,
      candidate: downloadableCandidate(),
      partSize,
      fetch,
      resolveHost: publicResolver,
    });

    expect(result.original.sha256).toBe(sha256(bytes));
    expect(store.assembled.get(result.original.sourceId)).toEqual(bytes);
  });

  it("maps only public-domain plain-text Gutendex editions to downloadable candidates", async () => {
    const fetch = vi.fn<TianwangFetch>(async (url) => {
      expect(url).toBe("https://gutendex.com/books?search=Frankenstein");
      return new Response(JSON.stringify({
        results: [{
          id: 84,
          title: "Frankenstein; Or, The Modern Prometheus",
          authors: [{ name: "Shelley, Mary Wollstonecraft" }],
          copyright: false,
          formats: {
            "text/plain; charset=utf-8": "https://www.gutenberg.org/files/84/84-0.txt",
          },
        }, {
          id: 99,
          title: "Metadata only",
          authors: [{ name: "Unknown" }],
          copyright: false,
          formats: { "text/html": "https://example.test/99.html" },
        }],
      }), { headers: { "content-type": "application/json" } });
    });

    const provider = createGutendexSourceProvider({ fetch });
    await expect(provider.search({ title: "Frankenstein" })).resolves.toEqual([
      expect.objectContaining({
        id: "gutendex-84",
        availability: "downloadable",
        rightsBasis: "public_domain",
        declaredEncoding: "utf-8",
      }),
      expect.objectContaining({
        id: "gutendex-99",
        availability: "metadata_only",
        rightsBasis: "public_domain",
      }),
    ]);
  });
});

function downloadableCandidate(): TianwangSourceCandidate {
  return {
    id: "edition-1",
    providerId: "authorized",
    title: "雨城失忆录",
    author: "测试作者",
    sourceUrl: "https://downloads.example/rain-city.txt",
    availability: "downloadable",
    rightsBasis: "user_authorized",
    declaredEncoding: "utf-8",
    completeness: 1,
  };
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
