/**
 * 内存版 S3 fake —— 给依赖对象存储的单测注入（__setS3ForTest）。
 *
 * 支持工作流产物 / 书文件 / 工作区用到的全部指令：Put / Get（字节与文本两种
 * 读法）/ Delete 单个与前缀列举 / DeleteObjects 批量。Body 一律按字节存，
 * 文本读法在 fake 里做 utf-8 解码，跟真 S3 的语义一致。
 */
import { vi } from "vitest";

export interface FakeS3 {
  readonly store: Map<string, Uint8Array>;
  readonly send: (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => Promise<unknown>;
}

export function fakeS3(store = new Map<string, Uint8Array>()): FakeS3 {
  const toBytes = (body: unknown): Uint8Array =>
    typeof body === "string" ? new TextEncoder().encode(body) : new Uint8Array(body as ArrayBuffer);
  return {
    store,
    send: vi.fn(async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
      const type = cmd.constructor.name;
      const Key = cmd.input.Key as string | undefined;
      if (type === "PutObjectCommand") { store.set(Key!, toBytes(cmd.input.Body)); return {}; }
      if (type === "GetObjectCommand") {
        if (!store.has(Key!)) throw Object.assign(new Error("NoSuchKey"), { name: "NoSuchKey" });
        const bytes = store.get(Key!)!;
        return {
          Body: {
            transformToByteArray: async () => bytes,
            transformToString: async () => new TextDecoder().decode(bytes),
          },
        };
      }
      if (type === "HeadObjectCommand") {
        if (!store.has(Key!)) throw Object.assign(new Error("NotFound"), { name: "NotFound" });
        return { ContentLength: store.get(Key!)!.byteLength };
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
        return { Contents: keys.map((k) => ({ Key: k })), IsTruncated: false };
      }
      if (type === "DeleteObjectsCommand") {
        const objs = cmd.input.Delete as { Objects: Array<{ Key: string }> };
        for (const o of objs.Objects) store.delete(o.Key);
        return {};
      }
      if (type === "DeleteObjectCommand") {
        store.delete(Key!);
        return {};
      }
      return {};
    }),
  };
}
