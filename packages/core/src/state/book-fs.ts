/**
 * 书/工作区文件的 fs 门面 —— 形状还是 `node:fs/promises`，底下是库 + 对象存储。
 *
 * ── 为什么是门面而不是逐个改调用点 ──
 *
 * 书稿的读写有约一百处（runner.ts 58 处、manager.ts 44 处），全都长成
 * `readFile(join(storyDir, "current_state.md"))` 这样。逐个换成
 * `persistence.readFile(bookId, "story/current_state.md")` 要动一百个地方，
 * 每一处都可能把 bookId 或相对路径拼错，而拼错的表现是**静默读到空**——
 * 世界观没了、大纲没了，模型照样往下写。
 *
 * 门面把「绝对路径 → (分域, id, 相对键)」这一步收在一个地方：调用点一个字
 * 不用改，磁盘这条链路一次断干净。路径从此是**逻辑键**，不是本机位置。
 *
 * ── 认哪些段 ──
 *
 *   books/<id>/…            → 书稿：PG book 表 + 对象存储 books/<id>/（必经库，
 *                             这是主要真相源）。
 *   uploads|translations|interactive-films|worlds|shorts|covers|dramas|
 *   storyboards/<id>/…      → 工作区（db/workspace-store.ts）：配了 S3 就进
 *                             对象存储 + PG 登记；没配（本地开发/测试）原样
 *                             落真实磁盘——行为与迁移前一致。
 *
 * ── 对象存储没有目录 ──
 *
 * 所以 `mkdir` 在书域是空操作；工作区未启用库存储时仍走真 fs（mkdir 语义
 * 真实存在）。`readdir` 在书域按前缀过滤键。
 *
 * ── 谁不该走这里 ──
 *
 * 临时目录、包内资源原样交给真 fs，门面照转——否则调用点又要分两套写法。
 */
import * as realFs from "node:fs/promises";
import { assertBotBookAccess, botCanAccessBook, currentBotBookIds } from "../db/bot-book-access.js";
import { isAbsolute, sep } from "node:path";
import { getBookPersistence } from "./book-persistence.js";
import {
  isWorkspaceSegment, isWorkspaceStorageEnabled,
  putWorkspaceFile, readWorkspaceBinary, readWorkspaceFile, listWorkspaceFiles,
  deleteWorkspaceFile, deleteWorkspaceTree, deleteWorkspaceRootRow,
  renameWorkspaceRoot, type WorkspaceSegment,
} from "../db/workspace-store.js";

export interface BookFs {
  readFile(path: string, encoding?: unknown): Promise<string>;
  writeFile(path: string, content: string | Uint8Array, options?: unknown): Promise<void>;
  /** 二进制原样存取：EPUB、PNG 这类内容过一遍 utf-8 就毁了。 */
  readFileBinary(path: string): Promise<Uint8Array>;
  writeFileBinary(path: string, content: Uint8Array): Promise<void>;
  mkdir(path: string, options?: unknown): Promise<void>;
  readdir(path: string): Promise<string[]>;
  /** 要区分文件与"目录"时用这个。分成两个方法是因为联合返回值在调用点很难用。 */
  readdirTypes(path: string): Promise<DirentLike[]>;
  rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>;
  unlink(path: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  stat(path: string): Promise<{ size: number; mtimeMs: number; mtime: Date; birthtime?: Date; isFile(): boolean; isDirectory(): boolean }>;
  access(path: string): Promise<void>;
}

export interface DirentLike {
  readonly name: string;
  /** 所在目录的绝对路径。与 node 的 Dirent.parentPath 同义。 */
  readonly parentPath: string;
  isFile(): boolean;
  isDirectory(): boolean;
}

export type PathSplit =
  | { segment: "books"; id: string; rel: string }
  | { segment: WorkspaceSegment; id: string; rel: string };

/**
 * 绝对路径 → (分域, id, 相对键)。不认得的路径返回 null，交给真 fs。
 *
 * 认「路径里最后一个已知段」，而不是拿项目根去 relative：调用点分散在
 * 四个包十来个文件里，有的手上只有 `bookDir`、有的只有 `storyDir`，
 * 为了切路径把 projectRoot 一层层传下去，传漏一处就是**静默走回真 fs**——
 * 写进了本机磁盘，而谁也不会发现。路径自己认就没有这个漏。
 */
export function splitPath(path: string): PathSplit | null {
  if (!isAbsolute(path)) return null;
  const parts = path.split(sep).filter(Boolean);
  for (let at = parts.length - 2; at >= 0; at -= 1) {
    const segment = parts[at]!;
    const id = parts[at + 1]!;
    if (!id) continue;
    if (segment === "books" || isWorkspaceSegment(segment)) {
      return { segment, id, rel: parts.slice(at + 2).join("/") };
    }
  }
  return null;
}

/** 兼容旧名字：书域判定。 */
export function splitBookPath(path: string): { bookId: string; rel: string } | null {
  const at = splitPath(path);
  return at && at.segment === "books" ? { bookId: at.id, rel: at.rel } : null;
}

/** ENOENT：调用方普遍靠 `.catch(() => fallback)` 和 `code === "ENOENT"` 分支。 */
function notFound(path: string): NodeJS.ErrnoException {
  const error = new Error(`ENOENT: no such file or directory, open '${path}'`) as NodeJS.ErrnoException;
  error.code = "ENOENT";
  return error;
}

/**
 * 工作区段在没有库存储时的行为：原样真 fs。
 *
 * 平台部署必配 S3；本地开发/单测没配，回落磁盘让行为与迁移前完全一致——
 * 否则每个测试夹具都得先起 MinIO。
 */
function workspaceEnabled(): boolean {
  return isWorkspaceStorageEnabled();
}

/**
 * 建一个门面。
 *
 * @param booksRoot 兼容旧签名，已不使用：路径按已知段自己认。
 *                  见 {@link splitPath}。
 */
export function createBookFs(_booksRoot?: string): BookFs {
  const split = (path: string) => {
    const at = splitPath(path);
    if (at?.segment === "books") assertBotBookAccess(at.id);
    return at;
  };

  const listUnderBooks = async (bookId: string, prefix: string): Promise<string[]> => {
    const keys = await getBookPersistence().listFiles(bookId).catch(() => [] as ReadonlyArray<string>);
    return keys.filter((k) => (prefix ? k.startsWith(`${prefix}/`) : true));
  };

  const listUnder = async (at: PathSplit, prefix: string): Promise<string[]> => {
    if (at.segment === "books") return listUnderBooks(at.id, prefix);
    if (!workspaceEnabled()) return [];
    return listWorkspaceFiles(at.segment, at.id, prefix).catch(() => []);
  };

  /** 只回这一层：`story/roles/主要角色/x.md` 在 `story/` 下是目录项 roles。 */
  const oneLevel = async (
    at: PathSplit, rel: string,
  ): Promise<{ files: string[]; dirs: string[] }> => {
    const prefix = rel ? `${rel}/` : "";
    const files = new Set<string>();
    const dirs = new Set<string>();
    for (const key of await listUnder(at, rel)) {
      const tail = key.slice(prefix.length);
      const slash = tail.indexOf("/");
      if (slash < 0) files.add(tail);
      else dirs.add(tail.slice(0, slash));
    }
    return { files: [...files], dirs: [...dirs] };
  };

  return {
    async readFile(path) {
      const at = splitPath(path);
      if (!at) return realFs.readFile(path, "utf-8");
      // 书配置在 PG 的列里，不在文件表——它有几十处读改写，走键值会丢并发更新。
      if (at.segment === "books" && at.rel === "book.json") {
        const config = await getBookPersistence().loadBook(at.id);
        if (!config) throw notFound(path);
        return JSON.stringify(config, null, 2);
      }
      if (at.segment === "books") {
        assertBotBookAccess(at.id);
        const content = await getBookPersistence().readFile(at.id, at.rel);
        if (content === null) throw notFound(path);
        return content;
      }
      if (!workspaceEnabled()) return realFs.readFile(path, "utf-8");
      const content = await readWorkspaceFile(at.segment, at.id, at.rel);
      if (content === null) throw notFound(path);
      return content;
    },

    async writeFile(path, content) {
      const at = splitPath(path);
      const text = typeof content === "string" ? content : Buffer.from(content).toString("utf-8");
      if (!at) { await realFs.writeFile(path, text, "utf-8"); return; }
      if (at.segment === "books") {
        if (at.rel === "book.json") {
          // 按路径段里的 id 存，不用 config.id：建书的暂存目录（.tmp-*）转正
          // 靠 rename 重键，提前按真 id 存会让暂存期的 stat/rename 读不到。
          await getBookPersistence().saveBook({ ...(JSON.parse(text) as Record<string, unknown>), id: at.id } as never);
          return;
        }
        assertBotBookAccess(at.id);
        await getBookPersistence().putFile(at.id, at.rel, text);
        return;
      }
      if (!workspaceEnabled()) { await realFs.writeFile(path, text, "utf-8"); return; }
      await putWorkspaceFile(at.segment, at.id, at.rel, text);
    },

    async readFileBinary(path) {
      const at = split(path);
      if (!at) return realFs.readFile(path);
      if (at.segment === "books") {
        const persistence = getBookPersistence();
        const bytes = await persistence.readFileBytes?.(at.id, at.rel);
        if (bytes !== null && bytes !== undefined) return bytes;
        // 文本键按字节读：utf-8 往返无损。
        const content = await persistence.readFile(at.id, at.rel);
        if (content === null) throw notFound(path);
        return Buffer.from(content, "utf-8");
      }
      if (!workspaceEnabled()) return realFs.readFile(path);
      const bytes = await readWorkspaceBinary(at.segment, at.id, at.rel);
      if (bytes === null) throw notFound(path);
      return bytes;
    },

    async writeFileBinary(path, content) {
      const at = split(path);
      if (!at) { await realFs.writeFile(path, content); return; }
      if (at.segment === "books") {
        // 二进制走 persistence 的字节通道；缺失的实现明确报错，
        // 绝不悄悄过 utf-8/latin1（EPUB/PNG 会毁）。
        const persistence = getBookPersistence();
        if (!persistence.putFileBytes) {
          throw new Error(`BookPersistence does not support binary files: ${path}`);
        }
        await persistence.putFileBytes(at.id, at.rel, content);
        return;
      }
      if (!workspaceEnabled()) { await realFs.writeFile(path, content); return; }
      await putWorkspaceFile(at.segment, at.id, at.rel, content);
    },

    async mkdir(path, options) {
      const at = splitPath(path);
      // 键空间里没有目录这回事；工作区未启用库存储时跟真 fs 保持一致。
      if (!at || (at.segment !== "books" && !workspaceEnabled())) {
        await realFs.mkdir(path, (options ?? {}) as never);
      }
    },

    async readdir(path) {
      const at = split(path);
      if (!at || (at.segment !== "books" && !workspaceEnabled())) return realFs.readdir(path);
      const { files, dirs } = await oneLevel(at, at.rel);
      return [...files, ...dirs];
    },

    async readdirTypes(path) {
      const at = split(path);
      if (!at || (at.segment !== "books" && !workspaceEnabled())) {
        return (await realFs.readdir(path, { withFileTypes: true })).map((e) => ({
          name: e.name, parentPath: e.parentPath, isFile: () => e.isFile(), isDirectory: () => e.isDirectory(),
        }));
      }
      const { files, dirs } = await oneLevel(at, at.rel);
      return [
        ...files.map((name) => ({ name, parentPath: path, isFile: () => true, isDirectory: () => false })),
        ...dirs.map((name) => ({ name, parentPath: path, isFile: () => false, isDirectory: () => true })),
      ];
    },

    async rm(path, options) {
      const at = splitPath(path);
      if (at?.segment === "books" && !botCanAccessBook(at.id)) {
        // The original creation flow first removes a not-yet-existing staging directory.
        // loadBook distinguishes that harmless cleanup from an existing unbound novel.
        if (options?.force && !await getBookPersistence().loadBook(at.id)) return;
        assertBotBookAccess(at.id);
      }
      if (!at || (at.segment !== "books" && !workspaceEnabled())) {
        await realFs.rm(path, (options ?? {}) as never);
        return;
      }
      if (at.segment === "books") {
        const persistence = getBookPersistence();
        if (!at.rel) { await persistence.deleteBook(at.id); return; }
        const keys = options?.recursive ? await listUnderBooks(at.id, at.rel) : [];
        for (const key of [at.rel, ...keys]) await persistence.deleteFile(at.id, key).catch(() => undefined);
        return;
      }
      if (!workspaceEnabled()) { await realFs.rm(path, (options ?? {}) as never); return; }
      if (!at.rel) {
        await deleteWorkspaceTree(at.segment, at.id);
        await deleteWorkspaceRootRow(at.segment, at.id);
        return;
      }
      const keys = options?.recursive ? await listWorkspaceFiles(at.segment, at.id, at.rel) : [];
      for (const key of [at.rel, ...keys]) await deleteWorkspaceFile(at.segment, at.id, key).catch(() => undefined);
    },

    async unlink(path) {
      const at = split(path);
      if (!at || (at.segment !== "books" && !workspaceEnabled())) {
        await realFs.unlink(path);
        return;
      }
      if (at.segment === "books") {
        await getBookPersistence().deleteFile(at.id, at.rel);
        return;
      }
      await deleteWorkspaceFile(at.segment, at.id, at.rel);
    },

    async rename(from, to) {
      const a = split(from);
      const b = splitPath(to);
      if (!a || !b || (a.segment !== "books" && !workspaceEnabled())) {
        await realFs.rename(from, to);
        return;
      }
      if (a.segment === "books" && b.segment === "books") {
        const persistence = getBookPersistence();
        // The original staged creation needs its final book and binding before moving files.
        // saveBook still rejects an existing unbound destination and keeps both writes atomic.
        if (!a.rel && !b.rel && currentBotBookIds() !== undefined) {
          const config = await persistence.loadBook(a.id);
          if (config) await persistence.saveBook({ ...config, id: b.id } as never);
        }
        assertBotBookAccess(b.id);
        // 目录改名 = 整本书换 id（建书的暂存目录转正就是这个）。
        const keys = a.rel ? [a.rel, ...await listUnderBooks(a.id, a.rel)] : await listUnderBooks(a.id, "");
        for (const key of keys) {
          const content = await persistence.readFile(a.id, key);
          if (content === null) continue;
          const target = a.rel ? `${b.rel}${key.slice(a.rel.length)}` : key;
          await persistence.putFile(b.id, target, content);
          await persistence.deleteFile(a.id, key).catch(() => undefined);
        }
        if (!a.rel) {
          const config = await persistence.loadBook(a.id);
          if (config) {
            await persistence.saveBook({ ...config, id: b.id } as never);
            await persistence.deleteBook(a.id).catch(() => undefined);
          }
        }
        return;
      }
      // 工作区改名/换 id：把树搬过去。本地 dev（未启用库存储）早已走真 fs。
      // 跨域改名（书 ↔ 工作区）没有语义，明确拒绝而不是悄悄搬错地方。
      if (a.segment === "books" || b.segment === "books") {
        throw new Error(`rename: cannot move between books and workspace domains: ${from} -> ${to}`);
      }
      const keys = a.rel ? [a.rel, ...await listWorkspaceFiles(a.segment, a.id, a.rel)] : await listWorkspaceFiles(a.segment, a.id, "");
      for (const key of keys) {
        const bytes = await readWorkspaceBinary(a.segment, a.id, key);
        if (bytes === null) continue;
        const target = a.rel ? `${b.rel}${key.slice(a.rel.length)}` : key;
        await putWorkspaceFile(b.segment, b.id, target, bytes);
        await deleteWorkspaceFile(a.segment, a.id, key).catch(() => undefined);
      }
      if (!a.rel && a.segment === b.segment) {
        await renameWorkspaceRoot(a.segment, a.id, b.id);
      }
    },

    async stat(path) {
      const at = split(path);
      if (!at || (at.segment !== "books" && !workspaceEnabled())) return realFs.stat(path) as never;
      if (at.segment === "books") {
        if (!at.rel) {
          const config = await getBookPersistence().loadBook(at.id);
          if (!config) throw notFound(path);
          return { size: 0, mtimeMs: Date.now(), mtime: new Date(), birthtime: new Date(), isFile: () => false, isDirectory: () => true };
        }
        if (at.rel === "book.json") {
          const config = await getBookPersistence().loadBook(at.id);
          if (!config) throw notFound(path);
          const size = Buffer.byteLength(JSON.stringify(config));
          return { size, mtimeMs: Date.now(), mtime: new Date(), birthtime: new Date(), isFile: () => true, isDirectory: () => false };
        }
        const content = await getBookPersistence().readFile(at.id, at.rel);
        if (content !== null) {
          return {
            size: Buffer.byteLength(content, "utf-8"),
            // 对象存储不回改动时间；调用方只拿它排序/打时间戳，给「现在」比抛错好。
            mtimeMs: Date.now(),
            mtime: new Date(),
            birthtime: new Date(),
            isFile: () => true, isDirectory: () => false,
          };
        }
        // 目录：底下有键就算存在。
        if ((await listUnderBooks(at.id, at.rel)).length > 0) {
          return { size: 0, mtimeMs: Date.now(), mtime: new Date(), birthtime: new Date(), isFile: () => false, isDirectory: () => true };
        }
        throw notFound(path);
      }
      // 工作区段：真实目录时走真 fs（未启用库存储已在上方拦下）。
      const bytes = await readWorkspaceBinary(at.segment, at.id, at.rel).catch(() => null);
      if (bytes !== null) {
        return { size: bytes.byteLength, mtimeMs: Date.now(), mtime: new Date(), birthtime: new Date(), isFile: () => true, isDirectory: () => false };
      }
      if ((await listWorkspaceFiles(at.segment, at.id, at.rel)).length > 0) {
        return { size: 0, mtimeMs: Date.now(), mtime: new Date(), birthtime: new Date(), isFile: () => false, isDirectory: () => true };
      }
      throw notFound(path);
    },

    async access(path) {
      await this.stat(path);
    },
  };
}

/**
 * 全局单例门面。
 *
 * 路径自己认已知段，所以不需要每个调用点各建一个——建多个只会让
 * 「路径怎么切」有多份实现。
 */
export const bookFs: BookFs = createBookFs();

/* ══════════════════════════════════════════════════════════════════
   顶替 node:fs/promises 的自由函数
   ══════════════════════════════════════════════════════════════════ */

/**
 * 与 `node:fs/promises` 同名同形的一组函数：**已知段路径走库/对象存储，其余
 * 原样交给真 fs**。
 *
 * 为什么要这一层而不是逐个调用点改成 `bookFs.x()`：这些读写散在四十多个
 * 文件里，判断「这一处是不是受管路径」要靠人眼看上下文，看漏一处的表现是
 * **一半读库一半读盘**——写进库的读不回来、写到盘上的没人清，而两边都不报错。
 * 换成整体顶替之后，判断交给 `splitPath`，路径自己说了算。
 */
export async function readFile(path: string, encoding?: BufferEncoding | { encoding?: BufferEncoding }): Promise<string>;
export async function readFile(path: string, encoding?: unknown): Promise<string> {
  if (splitPath(path)) return bookFs.readFile(path);
  const enc = typeof encoding === "string" ? encoding : (encoding as { encoding?: BufferEncoding } | undefined)?.encoding;
  return realFs.readFile(path, (enc ?? "utf-8") as BufferEncoding);
}

export async function writeFile(path: string, content: string | Uint8Array, options?: unknown): Promise<void> {
  if (splitPath(path)) { await bookFs.writeFile(path, content); return; }
  await realFs.writeFile(path, content as never, (options ?? "utf-8") as never);
}

/** 二进制写：EPUB/PNG 等内容必须走这里，utf-8 往返会毁掉字节。 */
export async function writeFileBinary(path: string, content: Uint8Array): Promise<void> {
  await bookFs.writeFileBinary(path, content);
}

/** 二进制读：配对 writeFileBinary / 真实文件。 */
export async function readFileBinary(path: string): Promise<Uint8Array> {
  return bookFs.readFileBinary(path);
}

export async function appendFile(path: string, content: string, _encoding?: string): Promise<void> {
  if (splitPath(path)) {
    const existing = await bookFs.readFile(path).catch(() => "");
    await bookFs.writeFile(path, existing + content);
    return;
  }
  await realFs.appendFile(path, content, "utf-8");
}

export async function mkdir(path: string, options?: unknown): Promise<string | undefined> {
  const at = splitPath(path);
  // 书域与（启用库存储的）工作区没有目录概念；未启用库存储的工作区跟随真 fs。
  if (!at || at.segment === "books" || !workspaceEnabled()) {
    if (at && at.segment === "books") return undefined;
    return realFs.mkdir(path, (options ?? {}) as never);
  }
  return undefined;
}

export async function readdir(path: string): Promise<string[]>;
export async function readdir(path: string, options: { withFileTypes: true; recursive?: boolean }): Promise<DirentLike[]>;
export async function readdir(
  path: string,
  options?: { withFileTypes?: boolean; recursive?: boolean },
): Promise<string[] | DirentLike[]> {
  if (!options?.withFileTypes) return bookFs.readdir(path);
  const top = await bookFs.readdirTypes(path);
  if (!options.recursive) return top;
  // 递归展开：调用方靠 parentPath + name 拼回完整路径。
  const out: DirentLike[] = [];
  for (const entry of top) {
    out.push(entry);
    if (entry.isDirectory()) {
      out.push(...await readdir(`${path}/${entry.name}`, { withFileTypes: true, recursive: true }));
    }
  }
  return out;
}

/** 句柄类操作只对真文件系统有意义（书内写锁已经挪去临时目录）。 */
export const open = realFs.open;
export const copyFile = realFs.copyFile;

/*
 * 临时目录与权限类操作在键空间里没有对应物，一律透传真 fs——
 * 测试夹具建临时目录（mkdtemp）就是这么用的。
 */
export const mkdtemp = realFs.mkdtemp;
export const chmod = realFs.chmod;
export const chown = realFs.chown;
export const readlink = realFs.readlink;
export const realpath = realFs.realpath;
export const symlink = realFs.symlink;
export const link = realFs.link;
export const truncate = realFs.truncate;
export const utimes = realFs.utimes;

export async function rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void> {
  await bookFs.rm(path, options ?? {});
}

export async function unlink(path: string): Promise<void> {
  await bookFs.unlink(path);
}

export async function rename(from: string, to: string): Promise<void> {
  await bookFs.rename(from, to);
}

export async function stat(path: string): Promise<{ size: number; mtimeMs: number; mtime: Date; birthtime?: Date; isFile(): boolean; isDirectory(): boolean }> {
  return bookFs.stat(path);
}

/** 受管路径没有符号链接这回事，等同 stat。 */
export async function lstat(path: string): Promise<{ size: number; mtimeMs: number; mtime: Date; birthtime?: Date; isFile(): boolean; isDirectory(): boolean }> {
  if (splitPath(path)) return bookFs.stat(path);
  return realFs.lstat(path) as never;
}

export async function access(path: string): Promise<void> {
  await bookFs.access(path);
}

/** 递归复制。受管路径是「把一批键复制到另一个前缀下」。 */
export async function cp(from: string, to: string, options?: { recursive?: boolean; force?: boolean; errorOnExist?: boolean }): Promise<void> {
  const a = splitPath(from);
  const b = splitPath(to);
  if (!a || !b) { await realFs.cp(from, to, (options ?? {}) as never); return; }
  const names = await bookFs.readdir(from).catch(() => [] as string[]);
  const single = await bookFs.readFile(from).catch(() => null);
  if (single !== null) { await bookFs.writeFile(to, single); return; }
  for (const name of names) await cp(`${from}/${name}`, `${to}/${name}`, options);
}
