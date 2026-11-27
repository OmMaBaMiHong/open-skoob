import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { TianwangNovelIndexSchema, type TianwangNovelIndex } from "./model.js";

/**
 * 索引与章节正文的读写后端。
 *
 * 抽出来是为了让母本走对象存储：老实现把 `<bookDir>/story/index/*.json` 与
 * `<bookDir>/chapters/*.md` 都当本机文件读，于是「母本存在哪」和「检索从哪
 * 读」是两处——存 MinIO、查磁盘，同一份数据两个真相源。
 *
 * 写书那条路（`books/<id>/`）仍然是本机目录，用默认的文件系统实现；
 * 母本那条路注入对象存储实现。检索算法一行都不用改。
 */
import type { TianwangIndexIO } from "@skoob/engine-contracts";
export type { TianwangIndexIO } from "@skoob/engine-contracts";

export class TianwangNovelIndexStore {
  readonly path: string;
  private readonly bookDir: string;
  private readonly io: TianwangIndexIO | undefined;

  /**
   * @param io 注入的读写后端。不传就是本机文件（写书那条路），
   *           传了就完全不碰磁盘（母本走对象存储）。
   */
  constructor(bookDir: string, io?: TianwangIndexIO) {
    this.bookDir = resolve(bookDir);
    this.path = join(this.bookDir, "story", "index", "tianwang-index.v2.json");
    this.io = io;
  }

  async load(): Promise<TianwangNovelIndex> {
    const raw: unknown = JSON.parse(
      this.io ? await this.io.readIndex() : await readFile(this.path, "utf-8"),
    );
    if (typeof raw === "object" && raw !== null && (raw as { schemaVersion?: unknown }).schemaVersion === 1) {
      throw new Error("Tianwang legacy PageIndex file detected; rebuild the index (tianwang-index-build) to migrate to v2.");
    }
    return TianwangNovelIndexSchema.parse(raw);
  }

  async save(index: TianwangNovelIndex): Promise<void> {
    const parsed = TianwangNovelIndexSchema.parse(index);
    if (this.io) {
      await this.io.writeIndex(`${JSON.stringify(parsed, null, 2)}\n`);
      return;
    }
    await mkdir(dirname(this.path), { recursive: true });
    const temporary = `${this.path}.${createHash("sha256").update(this.path).digest("hex").slice(0, 12)}.tmp`;
    await writeFile(temporary, `${JSON.stringify(parsed, null, 2)}\n`, "utf-8");
    try {
      await rename(temporary, this.path);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  async readSource(sourcePath: string): Promise<string> {
    if (!sourcePath || isAbsolute(sourcePath)) throw new Error(`Tianwang novel index source path is unsafe: ${sourcePath}`);
    if (this.io) {
      // 路径校验对两种后端一视同仁：对象键同样能被 `..` 拼出去。
      if (sourcePath.split(/[\\/]/u).includes("..")) {
        throw new Error(`Tianwang novel index source path escapes the book: ${sourcePath}`);
      }
      return this.io.readSource(sourcePath);
    }
    const target = resolve(this.bookDir, sourcePath);
    const offset = relative(this.bookDir, target);
    if (!offset || offset === ".." || offset.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`)) {
      throw new Error(`Tianwang novel index source path escapes the book: ${sourcePath}`);
    }
    return readFile(target, "utf-8");
  }
}
