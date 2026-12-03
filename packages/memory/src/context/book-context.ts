import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { renderContextSections } from "./assembly.js";

const PRIORITY_FILES = [
  "outline/story_frame.md",
  "outline/volume_map.md",
  "book_rules.md",
  "author_intent.md",
  "current_focus.md",
  "current_state.md",
];

const FULL_INLINE_CHAR_LIMIT = 6000;
const MAX_INDEX_HEADINGS_PER_FILE = 80;
const MAX_INDEX_HEADING_CHARS = 220;
/**
 * 全部 truth 文件的聚合字符预算（≈16k tokens，审计 P0-B/P1-B：跨文件无总上限，
 * 实测最大单本 123,732 字符 / 42 文件每轮全量前置）。超预算时从最低优先级文件开始
 * 降级为标题索引，优先级文件（PRIORITY_FILES）最后降级。
 */
const TOTAL_INLINE_CHAR_BUDGET = 48_000;

export interface ContextFileEntry {
  readonly name: string;
  isFile(): boolean;
  isDirectory(): boolean;
}

export interface BookContextFilePort {
  readdirTypes(path: string): Promise<ReadonlyArray<ContextFileEntry>>;
  readFile(path: string): Promise<string>;
}

export interface BookContextCompressionEvent {
  readonly category: "session_context";
  readonly phase: "start" | "end";
  readonly sources: ReadonlyArray<string>;
}

interface TruthFileSection {
  readonly name: string;
  readonly content: string;
}

export interface BookTruthContextOptions {
  readonly bookId: string | null;
  readonly booksDir: string;
  readonly fs: BookContextFilePort;
  readonly onContextCompression?: (event: BookContextCompressionEvent) => void;
}

/** One projection step: what will be injected, and how to place it into the (possibly compressed) history. */
export interface BookTruthContextPlan {
  /** Messages this plan injects; callers budget them as fixed input before compressing history. */
  readonly injectedMessages: ReadonlyArray<AgentMessage>;
  readonly apply: (messages: AgentMessage[]) => AgentMessage[];
}

interface AnchoredPack {
  /** The real user message the pack was read for; the pack sits immediately before it. */
  readonly anchor: AgentMessage;
  readonly hash: string;
  message: AgentMessage;
  stale: boolean;
}

const STALE_PACK_TEXT = "[较早的书籍上下文压缩包已被后文的更新版本取代。]";

/**
 * 书籍资料包的投影器（审计 P0-B 二次修正）。
 *
 * 位置：资料包插在「它为之读取的那条真实用户消息」之前，而不是整段对话末尾——
 * 末尾位置每个工具步都在变，anthropic 协议的最后一条 user 断点落在它身上就每步只写不读，
 * 模型最后读到的也是资料包而不是用户请求。锚定后，同一轮工具循环里资料包位置和内容都不变，
 * 新的 assistant/toolResult 只往后追加，前缀逐字节稳定。
 *
 * 版本：每轮（新的用户消息）读一次盘；内容哈希不变就不重复注入（旧包留在原位），
 * 变了才在本轮用户消息前放新包，旧包换成一行固定占位——只在真值文件真正变化时破一次前缀。
 * 一轮之内不重读：本轮工具写入的内容已经在工具结果里，模型需要全文时按文件读取。
 */
export function createBookTruthContextProjector(options: BookTruthContextOptions): {
  readonly prepare: (messages: AgentMessage[]) => Promise<BookTruthContextPlan>;
} {
  const passthrough: BookTruthContextPlan = { injectedMessages: [], apply: messages => messages };
  if (options.bookId === null) return { prepare: async () => passthrough };

  const storyDir = join(options.booksDir, options.bookId, "story");
  const packs: AnchoredPack[] = [];
  /** 已为之读过盘的用户消息：同一轮工具循环的后续步骤不再重读、不再换包。 */
  let checkedAnchor: AgentMessage | undefined;

  const readPack = async (): Promise<{ readonly body: string; readonly hash: string } | null> => {
    const sections = await readTruthFiles(options.fs, storyDir);
    if (sections.length === 0) return null;

    // 聚合预算：按「实际内联量」累计，从最低优先级文件开始降级为标题索引。
    const demotedSources = applyTotalCharBudget(sections);
    const compactedSources = sections
      .filter(section => demotedSources.has(section.name) || section.content.length > FULL_INLINE_CHAR_LIMIT)
      .map(section => section.name);
    if (compactedSources.length > 0) {
      options.onContextCompression?.({ category: "session_context", phase: "start", sources: compactedSources });
    }
    const body = renderContextSections([
      {
        source: "book-context-intro",
        content: "[以下是当前书籍的上下文压缩包，在本轮用户请求之前附带，自动从磁盘读取生成。请基于这些内容进行创作和判断；需要完整原文时再按文件读取。]",
      },
      ...sections.map(section => ({
        source: section.name,
        content: renderContextSection(section, demotedSources.has(section.name)),
      })),
    ]);
    if (compactedSources.length > 0) {
      options.onContextCompression?.({ category: "session_context", phase: "end", sources: compactedSources });
    }
    return { body, hash: createHash("sha256").update(body).digest("hex") };
  };

  return {
    async prepare(messages) {
      const anchor = latestUserMessage(messages);
      const newest = packs.at(-1);
      if (!anchor || anchor !== checkedAnchor) {
        checkedAnchor = anchor;
        const pack = await readPack();
        if (pack && pack.hash !== newest?.hash) {
          for (const previous of packs) {
            if (previous.stale) continue;
            previous.stale = true;
            previous.message = { role: "user", content: STALE_PACK_TEXT, timestamp: 0 };
          }
          const message: AgentMessage = { role: "user", content: pack.body, timestamp: 0 };
          // 没有用户消息可锚（极少见）：退化为本次追加在末尾，不进入锚定表。
          if (!anchor) return { injectedMessages: [message], apply: projected => [...projected, message] };
          packs.push({ anchor, hash: pack.hash, message, stale: false });
        } else if (!pack && !newest) {
          return passthrough;
        }
      }
      const current = packs.at(-1);
      if (!current) return passthrough;
      const byAnchor = new Map(packs.map(pack => [pack.anchor, pack.message]));
      return {
        injectedMessages: packs.map(pack => pack.message),
        apply: projected => {
          const out: AgentMessage[] = [];
          let placedCurrent = false;
          for (const message of projected) {
            const pack = byAnchor.get(message);
            if (pack) {
              out.push(pack);
              if (pack === current.message) placedCurrent = true;
            }
            out.push(message);
          }
          if (placedCurrent) return out;
          // 当前包的锚点被历史压缩摘要掉了：放回最新一条用户消息之前。
          const latest = latestUserMessage(out);
          const index = latest ? out.lastIndexOf(latest) : -1;
          return index < 0 ? [...out, current.message] : [...out.slice(0, index), current.message, ...out.slice(index)];
        },
      };
    },
  };
}

/** Transform form of the projector (no history compression in between). */
export function createBookTruthContextTransform(
  options: BookTruthContextOptions,
): (messages: AgentMessage[], signal?: AbortSignal) => Promise<AgentMessage[]> {
  const projector = createBookTruthContextProjector(options);
  return async messages => (await projector.prepare(messages)).apply(messages);
}

function latestUserMessage(messages: ReadonlyArray<AgentMessage>): AgentMessage | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (message.role === "user") return message;
  }
  return undefined;
}

/**
 * 超聚合预算时返回被降级文件名集合；sections 按优先级升序（PRIORITY_FILES 在前）。
 * 只有 ≤ FULL_INLINE_CHAR_LIMIT 的文件才会全文内联（更大的本来就只给目录索引），
 * 所以按实际内联量累计，从最低优先级的小文件开始降级。
 */
function applyTotalCharBudget(sections: TruthFileSection[]): ReadonlySet<string> {
  const inlineSize = (section: TruthFileSection, demoted: boolean) => renderContextSection(section, demoted).length;
  let used = sections.reduce((sum, section) => sum + inlineSize(section, false), 0);
  const demoted = new Set<string>();
  for (let i = sections.length - 1; i >= 0 && used > TOTAL_INLINE_CHAR_BUDGET; i--) {
    const section = sections[i]!;
    if (section.content.length > FULL_INLINE_CHAR_LIMIT) continue;
    const saved = inlineSize(section, false) - inlineSize(section, true);
    if (saved <= 0) continue;
    demoted.add(section.name);
    used -= saved;
  }
  return demoted;
}

function renderContextSection(section: TruthFileSection, forceIndex = false): string {
  if (!forceIndex && section.content.length <= FULL_INLINE_CHAR_LIMIT) {
    return `=== ${section.name} ===\n${section.content}`;
  }

  const index = buildMarkdownFileIndex(section.content);
  return [
    `=== ${section.name} ===`,
    `[未全文注入：原文件 ${section.content.length} 字符 / ${index.totalLines} 行。以下为 Markdown 目录索引；避免让旧设定原文淹没当前用户指令。]`,
    index.lines.length > 0
      ? index.lines.join("\n")
      : "[未检测到 Markdown 标题；需要内容时按文件读取完整内容。]",
    index.omittedHeadings > 0 ? `[未注入标题数：${index.omittedHeadings}。]` : "",
  ].filter(Boolean).join("\n");
}

function buildMarkdownFileIndex(content: string): { readonly lines: ReadonlyArray<string>; readonly omittedHeadings: number; readonly totalLines: number } {
  const lines = content.split(/\r?\n/);
  const selected: string[] = [];
  let headingCount = 0;
  for (const rawLine of lines) {
    const heading = normalizeMarkdownHeading(rawLine);
    if (!heading) continue;
    headingCount += 1;
    if (selected.length < MAX_INDEX_HEADINGS_PER_FILE) selected.push(heading);
  }
  return { lines: selected, omittedHeadings: Math.max(0, headingCount - selected.length), totalLines: lines.length };
}

function normalizeMarkdownHeading(line: string): string | null {
  const trimmed = line.trimStart();
  const match = /^(#{1,6})\s+(.+?)\s*$/.exec(trimmed);
  if (!match) return null;
  const marker = match[1]!;
  const title = match[2]!;
  return `${marker} ${title.length > MAX_INDEX_HEADING_CHARS ? `${title.slice(0, MAX_INDEX_HEADING_CHARS - 1)}…` : title}`;
}

async function readTruthFiles(fs: BookContextFilePort, storyDir: string): Promise<TruthFileSection[]> {
  let files: string[];
  try {
    files = await listTruthMarkdownFiles(fs, storyDir);
  } catch {
    return [];
  }
  if (files.length === 0) return [];

  const prioritySet = new Set(PRIORITY_FILES);
  const prioritized = PRIORITY_FILES.filter(file => files.includes(file));
  const rest = files.filter(file => !prioritySet.has(file)).sort();
  const ordered = [...prioritized, ...rest];
  const loaded = await Promise.all(
    ordered.map(async (fileName): Promise<TruthFileSection | null> => {
      try {
        return { name: fileName, content: await fs.readFile(join(storyDir, fileName)) };
      } catch {
        // An unavailable optional truth file does not block the current request.
        return null;
      }
    }),
  );
  return loaded.filter((section): section is TruthFileSection => section !== null);
}

async function listTruthMarkdownFiles(fs: BookContextFilePort, storyDir: string): Promise<string[]> {
  const topEntries = await fs.readdirTypes(storyDir);
  const files = topEntries.filter(entry => entry.isFile() && entry.name.endsWith(".md")).map(entry => entry.name);
  for (const dirName of ["outline", "roles"]) files.push(...await listNestedMarkdownFiles(fs, storyDir, dirName));
  return files;
}

async function listNestedMarkdownFiles(fs: BookContextFilePort, storyDir: string, relativeDir: string): Promise<string[]> {
  const dirPath = join(storyDir, relativeDir);
  let entries: ReadonlyArray<ContextFileEntry>;
  try {
    entries = await fs.readdirTypes(dirPath);
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries) {
    const child = `${relativeDir}/${entry.name}`;
    if (entry.isFile() && entry.name.endsWith(".md")) files.push(child);
    else if (entry.isDirectory()) files.push(...await listNestedMarkdownFiles(fs, storyDir, child));
  }
  return files;
}
