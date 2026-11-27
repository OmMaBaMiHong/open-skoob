/**
 * 创作流程：把已确认的世界观 / 书名简介 / 大纲 / 角色落成书稿文件。
 *
 * 卷纲规划前调用。以前挂在 PipelineRunner 上（独立写手那一套），创作流程为此
 * 还得 new 一个 PipelineRunner；现在是创作流程自己的一步，只写文件、不调模型。
 */
import { createHash } from "node:crypto";
import { isAbsolute, join, relative } from "node:path";
import { BookConfigSchema, type BookConfig } from "../models/book.js";
import type { StateManager } from "../state/manager.js";
import { writeFoundationFiles, type ArchitectOutput } from "../agents/architect.js";
import type {
  CharacterFoundationOutput,
  OutlineFoundationOutput,
  TitleSynopsisFoundationOutput,
  WorldviewFoundationOutput,
} from "./foundation-adapter.js";

export interface CreationFoundationMaterializationInput {
  readonly loopId: string;
  readonly bookId: string;
  readonly platform: BookConfig["platform"];
  readonly language: NonNullable<BookConfig["language"]>;
  readonly inspiration: string;
  readonly genreId: string;
  readonly targetChapters: number;
  readonly chapterWordCount: number;
  readonly worldview: WorldviewFoundationOutput;
  readonly titleSynopsis: TitleSynopsisFoundationOutput;
  readonly outline: OutlineFoundationOutput;
  readonly characters: CharacterFoundationOutput;
}

interface CreationFoundationMaterializationManifest {
  readonly schemaVersion: 1;
  readonly loopId: string;
  readonly bookId: string;
  readonly sourceDigest: string;
}

interface NormalizedCreationFoundationMaterialization extends CreationFoundationMaterializationInput {
  readonly digestInput: Readonly<Record<string, unknown>>;
}

function normalizeCreationFoundationMaterialization(
  input: CreationFoundationMaterializationInput,
): NormalizedCreationFoundationMaterialization {
  const loopId = readCreationFoundationString(input.loopId, "loopId");
  const bookId = readCreationFoundationString(input.bookId, "bookId");
  const inspiration = readCreationFoundationString(input.inspiration, "inspiration");
  const genreId = readCreationFoundationString(input.genreId, "genreId");
  const worldview = {
    storyFrame: readCreationFoundationString(input.worldview?.storyFrame, "worldview.storyFrame"),
    bookRules: readCreationFoundationString(input.worldview?.bookRules, "worldview.bookRules"),
  };
  const titleSynopsis = {
    title: readCreationFoundationString(input.titleSynopsis?.title, "titleSynopsis.title"),
    synopsis: readCreationFoundationString(input.titleSynopsis?.synopsis, "titleSynopsis.synopsis"),
  };
  const outline = {
    volumeMap: readCreationFoundationString(input.outline?.volumeMap, "outline.volumeMap"),
    pendingHooks: readCreationFoundationString(input.outline?.pendingHooks, "outline.pendingHooks"),
  };
  if (!Array.isArray(input.characters?.roles) || input.characters.roles.length === 0) {
    throw new Error("Creation Foundation characters.roles must contain at least one role.");
  }
  const roleNames = new Set<string>();
  const roles = input.characters.roles.map((role, index) => {
    if (role.tier !== "major" && role.tier !== "minor") {
      throw new Error(`Creation Foundation characters.roles[${index}].tier is invalid.`);
    }
    const name = readCreationFoundationString(role.name, `characters.roles[${index}].name`);
    if (roleNames.has(name)) {
      throw new Error(`Creation Foundation contains duplicate character name: ${name}`);
    }
    roleNames.add(name);
    return {
      tier: role.tier,
      name,
      content: readCreationFoundationString(role.content, `characters.roles[${index}].content`),
    };
  });
  const targetChapters = readCreationFoundationPositiveInteger(
    input.targetChapters,
    "targetChapters",
  );
  const chapterWordCount = readCreationFoundationIntegerAtLeast(
    input.chapterWordCount,
    "chapterWordCount",
    1_000,
  );
  const platform = input.platform;
  const language = input.language;
  const digestInput = {
    schemaVersion: 1,
    loopId,
    bookId,
    platform,
    language,
    inspiration,
    genreId,
    targetChapters,
    chapterWordCount,
    worldview,
    titleSynopsis,
    outline,
    characters: { roles },
  };
  return {
    loopId,
    bookId,
    platform,
    language,
    inspiration,
    genreId,
    targetChapters,
    chapterWordCount,
    worldview,
    titleSynopsis,
    outline,
    characters: { roles },
    digestInput,
  };
}

function readCreationFoundationString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`Creation Foundation ${name} must be a non-empty string.`);
  }
  return value;
}

function readCreationFoundationPositiveInteger(value: unknown, name: string): number {
  if (!Number.isInteger(value) || (value as number) <= 0) {
    throw new Error(`Creation Foundation ${name} must be a positive integer.`);
  }
  return value as number;
}

function readCreationFoundationIntegerAtLeast(value: unknown, name: string, minimum: number): number {
  if (!Number.isInteger(value) || (value as number) < minimum) {
    throw new Error(`Creation Foundation ${name} must be an integer of at least ${minimum}.`);
  }
  return value as number;
}


function readCreationFoundationManifest(raw: string): CreationFoundationMaterializationManifest {
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("manifest must be an object");
  }
  const record = parsed as Readonly<Record<string, unknown>>;
  if (record.schemaVersion !== 1) throw new Error("manifest schemaVersion must be 1");
  return {
    schemaVersion: 1,
    loopId: readCreationFoundationString(record.loopId, "manifest.loopId"),
    bookId: readCreationFoundationString(record.bookId, "manifest.bookId"),
    sourceDigest: readCreationFoundationString(record.sourceDigest, "manifest.sourceDigest"),
  };
}

function assertContainedBookPath(booksDir: string, bookDir: string): void {
  const child = relative(booksDir, bookDir);
  if (
    !child
    || child === "."
    || isAbsolute(child)
    || child === ".."
    || child.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`)
  ) {
    throw new Error(`Creation Foundation bookId escapes the books directory: ${bookDir}`);
  }
}

function isDestinationExistsError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EEXIST" || code === "ENOTEMPTY";
}

export async function materializeCreationFoundation(
  state: StateManager,
  input: CreationFoundationMaterializationInput,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const normalized = normalizeCreationFoundationMaterialization(input);
  const sourceDigest = createHash("sha256")
    .update(JSON.stringify(normalized.digestInput))
    .digest("hex");
  const manifest: CreationFoundationMaterializationManifest = {
    schemaVersion: 1,
    loopId: normalized.loopId,
    bookId: normalized.bookId,
    sourceDigest,
  };
  const bookDir = state.bookDir(normalized.bookId);
  assertContainedBookPath(state.booksDir, bookDir);
  // 七步编排骨架(只有 book.json/chapters,无 story/):matches 会因目录不完整
  // 直接抛错,导致 materialize 从未执行、七步产物永远进不了 books/story/。
  // 骨架视为"尚未物化",跳过 matches 走下方 staging + rename 完整创建。
  if (!await isSevenStepSkeleton(state, bookDir) && await matchesExistingCreationFoundation(state, bookDir, manifest)) return;

  await state.fs.mkdir(state.booksDir, { recursive: true });
  const stagingBookDir = join(
    state.booksDir,
    `.tmp-creation-foundation-${sourceDigest}`,
  );
  await state.fs.rm(stagingBookDir, { recursive: true, force: true });

  const now = new Date().toISOString();
  const book = BookConfigSchema.parse({
    id: normalized.bookId,
    title: normalized.titleSynopsis.title,
    platform: normalized.platform,
    genre: normalized.genreId,
    status: "outlining",
    targetChapters: normalized.targetChapters,
    chapterWordCount: normalized.chapterWordCount,
    language: normalized.language,
    createdAt: now,
    updatedAt: now,
  });
  const foundation: ArchitectOutput = {
    storyBible: normalized.worldview.storyFrame,
    volumeOutline: normalized.outline.volumeMap,
    bookRules: normalized.worldview.bookRules,
    currentState: "",
    pendingHooks: normalized.outline.pendingHooks,
    storyFrame: normalized.worldview.storyFrame,
    volumeMap: normalized.outline.volumeMap,
    roles: normalized.characters.roles,
  };

  try {
    signal?.throwIfAborted();
    // 保留已有书的七步渐进状态(creationLoop/tianyanGraphId/templateIds 等),
    // 避免 materialize 用基础 BookConfigSchema 覆盖丢失——七步状态唯一在 book.json,
    // 覆盖后前端读不到流程状态/图谱 id(重启/卷首推演必现)。
    const existingBook = await state.loadBookConfig(normalized.bookId).catch(() => null) as Record<string, unknown> | null;
    const preserved: Record<string, unknown> = {};
    if (existingBook) {
      for (const key of ["creationLoop", "tianyanGraphId", "templateIds", "referenceBookIds", "authorInstruction"] as const) {
        if (existingBook[key] !== undefined) preserved[key] = existingBook[key];
      }
    }
    await state.saveBookConfigAt(stagingBookDir, { ...book, ...preserved });
    await writeFoundationFiles(
      stagingBookDir,
      foundation,
      true,
      normalized.language,
    );
    signal?.throwIfAborted();
    const storyDir = join(stagingBookDir, "story");
    await state.fs.writeFile(join(storyDir, "brief.md"), `${normalized.inspiration.trimEnd()}\n`, "utf-8");
    await state.fs.writeFile(
      join(storyDir, "synopsis.md"),
      `# ${normalized.titleSynopsis.title}\n\n${normalized.titleSynopsis.synopsis.trimEnd()}\n`,
      "utf-8",
    );
    await state.fs.writeFile(
      join(storyDir, "foundation-materialization.json"),
      `${JSON.stringify(manifest, null, 2)}\n`,
      "utf-8",
    );
    await state.ensureControlDocumentsAt(
      stagingBookDir,
      normalized.language,
      normalized.inspiration,
    );
    await state.saveChapterIndexAt(stagingBookDir, []);
    await state.snapshotStateAt(stagingBookDir, 0);
    signal?.throwIfAborted();
    if (!await state.isCompleteBookDirectory(stagingBookDir)) {
      throw new Error(`Creation Foundation staging directory is incomplete for book "${normalized.bookId}".`);
    }
    await state.fs.rename(stagingBookDir, bookDir);
  } catch (error) {
    // 七步编排模式:create_book 确认时会先落盘最小骨架(book.json +
    // chapters/index.json)让作品库立即可见,此时目录缺 story/ 等文件。
    // materialize 应把这份骨架升级为完整书目录,而不是拒绝覆盖。
    // 注意:不能 rm+rename 整体替换书目录——七步渐进落盘(每步确认写
    // story/)的文件(如 cycle_plan.md/current_state.md)会整体丢失,
    // 且 rm 窗口期间书目录不可用(并发读写 ENOENT)。改成合并:
    // staging 内容覆盖同名文件,保留书目录已有的渐进增量。
    if (isDestinationExistsError(error)) {
      await copyDirRecursive(state, stagingBookDir, bookDir);
      await state.fs.rm(stagingBookDir, { recursive: true, force: true }).catch(() => undefined);
      return;
    }
    await state.fs.rm(stagingBookDir, { recursive: true, force: true }).catch(() => undefined);
    if (isDestinationExistsError(error) && await matchesExistingCreationFoundation(state, bookDir, manifest)) {
      return;
    }
    throw error;
  }
}


async function isSevenStepSkeleton(state: StateManager, bookDir: string): Promise<boolean> {
  // 配置在 PG book 表；骨架 = 有配置、无 story/。
  try {
    await state.hasBookConfigAt(bookDir);
  } catch {
    return false;
  }
  const storyDir = join(bookDir, "story");
  try {
    await state.fs.stat(join(storyDir, "foundation-materialization.json"));
    return false; // 有 manifest = 完整 pipeline 产物,不是骨架
  } catch {
    return true; // 无 manifest + 有 book.json = 七步骨架
  }
}


async function matchesExistingCreationFoundation(
  state: StateManager,
  bookDir: string,
  expected: CreationFoundationMaterializationManifest,
): Promise<boolean> {
  if (!await pathExists(state, bookDir)) return false;
  if (!await state.isCompleteBookDirectory(bookDir)) {
    throw new Error(`Book "${expected.bookId}" already has an incomplete directory; refusing to overwrite it.`);
  }
  let actual: CreationFoundationMaterializationManifest;
  try {
    actual = readCreationFoundationManifest(await state.fs.readFile(
      join(bookDir, "story", "foundation-materialization.json"),
      "utf-8",
    ));
  } catch (error) {
    throw new Error(
      `Book "${expected.bookId}" already exists without a valid Creation Foundation manifest: ${String(error)}`,
    );
  }
  if (
    actual.loopId !== expected.loopId
    || actual.bookId !== expected.bookId
    || actual.sourceDigest !== expected.sourceDigest
  ) {
    throw new Error(`Book "${expected.bookId}" already exists with a different Creation Foundation input.`);
  }
  return true;
}


async function copyDirRecursive(state: StateManager, src: string, dest: string): Promise<void> {
  try {
    await state.fs.mkdir(dest, { recursive: true });
    const entries = await state.fs.readdirTypes(src);
    for (const entry of entries) {
      const srcPath = join(src, entry.name);
      const destPath = join(dest, entry.name);
      if (entry.isDirectory()) {
        await copyDirRecursive(state, srcPath, destPath);
      } else if (entry.isFile()) {
        try {
          const content = await state.fs.readFile(srcPath, "utf-8");
          await state.fs.writeFile(destPath, content, "utf-8");
        } catch {
          // Skip unreadable files.
        }
      }
    }
  } catch {
    // Source directory does not exist.
  }
}


async function pathExists(state: StateManager, path: string): Promise<boolean> {
  try {
    await state.fs.stat(path);
    return true;
  } catch {
    return false;
  }
}

