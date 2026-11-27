import { readFile as readFileLocal, readdir as readdirLocal } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";
import { z } from "zod";
import {
  TianwangIndexVolumeSchema,
  type NovelSourcePage,
  type TianwangIndexVolume,
} from "./model.js";

const BookSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
}).passthrough();

const ChapterSchema = z.object({
  number: z.number().int().positive(),
  title: z.string().min(1),
}).passthrough();

export interface TianwangBookSource {
  readonly bookId: string;
  readonly title: string;
  readonly pages: ReadonlyArray<NovelSourcePage>;
  readonly volumes: ReadonlyArray<TianwangIndexVolume>;
}

/** 书的读取后端。写书的书稿在宿主的真相源（PG + 对象存储），由宿主注入；不传则读本机盘（母本/测试）。 */
export interface TianwangBookReader {
  readonly readFile: (path: string, encoding: "utf-8") => Promise<string>;
  readonly readdir: (path: string) => Promise<string[]>;
}

export async function readTianwangBookSource(bookDir: string, reader?: TianwangBookReader): Promise<TianwangBookSource> {
  const readFile = reader?.readFile ?? readFileLocal;
  const readdir = reader?.readdir ?? readdirLocal;
  const root = resolve(bookDir);
  const chaptersDir = join(root, "chapters");
  const [bookRaw, chapterIndexRaw, files, volumesRaw] = await Promise.all([
    readFile(join(root, "book.json"), "utf-8"),
    readFile(join(chaptersDir, "index.json"), "utf-8"),
    readdir(chaptersDir),
    readFile(join(root, "volumes.json"), "utf-8").catch((error: unknown) => {
      if (typeof error === "object" && error !== null && Reflect.get(error, "code") === "ENOENT") return "[]";
      throw error;
    }),
  ]);
  const book = BookSchema.parse(JSON.parse(bookRaw));
  const chapters = z.array(ChapterSchema).min(1).parse(JSON.parse(chapterIndexRaw))
    .sort((left, right) => left.number - right.number);
  const volumes = z.array(TianwangIndexVolumeSchema).parse(JSON.parse(volumesRaw));
  const pages: NovelSourcePage[] = [];
  for (const chapter of chapters) {
    const prefix = String(chapter.number).padStart(4, "0");
    const matches = files.filter((file) => file.endsWith(".md") && new RegExp(`^0*${chapter.number}[_-]`, "u").test(file));
    const file = matches.find((candidate) => candidate.startsWith(prefix)) ?? matches[0];
    if (!file || matches.length > 1) {
      throw new Error(`Tianwang novel index cannot resolve one source file for chapter ${chapter.number}.`);
    }
    const absolute = join(chaptersDir, file);
    const content = await readFile(absolute, "utf-8");
    pages.push({
      page: pages.length + 1,
      kind: "chapter",
      chapterNumber: chapter.number,
      title: chapter.title || basename(file, ".md"),
      sourcePath: relative(root, absolute).replaceAll("\\", "/"),
      startOffset: 0,
      endOffset: content.length,
      content,
    });
  }
  return { bookId: book.id, title: book.title, pages, volumes };
}
