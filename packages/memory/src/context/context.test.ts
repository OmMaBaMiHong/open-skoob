import { describe, expect, it, vi } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  availableContextInputTokens,
  createBookTruthContextTransform,
  createGeneralContextTransform,
  deduplicateContextEntries,
  fitOptionalContextEntries,
  fitRecentContextItems,
  partitionContextEntries,
  type GeneralContextEstimateRequest,
  type GeneralContextSummaryRequest,
} from "./index.js";

const estimateTokens = ({ systemPrompt, messages, tools }: GeneralContextEstimateRequest): number =>
  Math.ceil((systemPrompt.length + JSON.stringify(messages).length + JSON.stringify(tools ?? []).length) / 4);
const makeError = (_code: string, message: string): Error => new Error(message);
const user = (content: string): AgentMessage => ({ role: "user", content, timestamp: 1 });

describe("shared context assembly", () => {
  it("treats missing model limits as unavailable and keeps all context", () => {
    // 审计 P1-H：未知窗口不再「完全不裁剪」，按保守默认预算生效
    expect(availableContextInputTokens(undefined)).toBe(24_000);
    expect(availableContextInputTokens({ contextWindowTokens: 0, reservedOutputTokens: 400 })).toBe(23_600);
    // 预留 ≥ 兜底窗口时不能把输入预算减成 0（可选记忆被静默清空），至少保留一半
    expect(availableContextInputTokens({ contextWindowTokens: 0, reservedOutputTokens: 32_000 })).toBe(12_000);
    expect(availableContextInputTokens({ contextWindowTokens: 2000, reservedOutputTokens: 400 })).toBe(1600);
    expect(fitRecentContextItems({ items: [1, 2, 3], maxItems: 2, estimateTokens: () => 999 })).toEqual([2, 3]);
    expect(fitRecentContextItems({ items: [1, 2, 3], maxItems: 3, availableInputTokens: 1, estimateTokens: () => 999 })).toEqual([3]);

    const entries = [
      { source: "memory:r1", reason: "accepted evidence", excerpt: "The key was buried." },
      { source: "memory:r1", reason: "same evidence", excerpt: "The key was buried." },
      { source: "memory:r1", reason: "different passage", excerpt: "The key was moved." },
    ];
    expect(deduplicateContextEntries(entries)).toEqual([entries[0], entries[2]]);
  });

  it("fits optional entries against the caller's fully assembled estimate", () => {
    const base = { source: "base", excerpt: "B" };
    const optional = [
      { source: "memory:1", excerpt: "x" },
      { source: "memory:2", excerpt: "12345678" },
    ];
    const fit = fitOptionalContextEntries({
      requiredEntries: [base],
      optionalEntries: optional,
      availableInputTokens: 10,
      estimateTokens: entries => 7 + entries.reduce((sum, entry) => sum + (entry.excerpt?.length ?? 0), 0),
    });

    expect(fit.entries).toEqual([base, optional[0]]);
    expect(fit.includedOptional).toEqual([optional[0]]);
    expect(fit.omittedOptional).toEqual([optional[1]]);
  });

  it("keeps protected context and assigns remaining budget only to distinct support entries", () => {
    const entries = [
      { source: "author-intent", reason: "required", excerpt: "Do not reveal the culprit." },
      { source: "memory:r1", reason: "support", excerpt: "The courier saw the seal." },
      { source: "memory:r1", reason: "duplicate", excerpt: "The courier saw the seal." },
    ];
    const partition = partitionContextEntries({
      entries,
      availableInputTokens: 500,
      isProtected: entry => entry.source === "author-intent",
      estimateTokens: values => values.reduce((sum, entry) => sum + (entry.excerpt?.length ?? 0), 0),
    });
    expect(partition.totalTokens).toBe("Do not reveal the culprit.".length + "The courier saw the seal.".length);
    expect(partition.protectedEntries).toEqual([entries[0]]);
    expect(partition.compressibleEntries).toEqual([entries[1]]);
  });
});

describe("book truth context", () => {
  it("orders required story files and keeps an unreadable file from blocking the task", async () => {
    const files = new Map([
      ["/books/b/story/current_focus.md", "Keep chapter 5 focused."],
      ["/books/b/story/book_rules.md", "The seal cannot break."],
    ]);
    const entry = (name: string, type: "file" | "directory") => ({
      name,
      isFile: () => type === "file",
      isDirectory: () => type === "directory",
    });
    const fs = {
      readdirTypes: vi.fn(async (path: string) => {
        if (path === "/books/b/story") return [entry("current_focus.md", "file"), entry("book_rules.md", "file"), entry("outline", "directory")];
        if (path === "/books/b/story/outline") return [entry("story_frame.md", "file")];
        throw new Error("directory absent");
      }),
      readFile: vi.fn(async (path: string) => {
        if (path.endsWith("outline/story_frame.md")) throw new Error("object unavailable");
        const content = files.get(path);
        if (content === undefined) throw new Error("missing");
        return content;
      }),
    };
    const transform = createBookTruthContextTransform({ bookId: "b", booksDir: "/books", fs });
    const original = [user("Continue chapter 5.")];
    const projected = await transform(original);
    // 资料包紧贴在它为之读取的用户请求之前，模型最后读到的是用户请求
    expect(projected.at(-1)).toBe(original[0]);
    const body = (projected[0] as Extract<AgentMessage, { role: "user" }>).content as string;
    expect(body.indexOf("book_rules.md")).toBeLessThan(body.indexOf("current_focus.md"));
    expect(body).toContain("The seal cannot break.");
    expect(body).toContain("Keep chapter 5 focused.");
    expect(body).not.toContain("story_frame.md");
  });

  it("demotes low-priority small files by actual inline size when the aggregate budget overflows", async () => {
    // 42 个 ~2.9k 字符的小文件（实测那本书的形状）：每个都会全文内联，旧实现只看 >6000 的大文件，预算形同虚设
    const names = Array.from({ length: 42 }, (_, i) => `zz_note_${String(i).padStart(2, "0")}.md`);
    const files = new Map<string, string>([["/books/b/story/book_rules.md", "The seal cannot break."]]);
    for (const name of names) files.set(`/books/b/story/${name}`, `## ${name} heading\n${"y".repeat(2900)}`);
    const entry = (name: string) => ({ name, isFile: () => true, isDirectory: () => false });
    const fs = {
      readdirTypes: vi.fn(async (path: string) => path === "/books/b/story" ? ["book_rules.md", ...names].map(entry) : []),
      readFile: vi.fn(async (path: string) => {
        const content = files.get(path);
        if (content === undefined) throw new Error("missing");
        return content;
      }),
    };
    const transform = createBookTruthContextTransform({ bookId: "b", booksDir: "/books", fs });
    const projected = await transform([user("Continue.")]);
    const body = (projected[0] as Extract<AgentMessage, { role: "user" }>).content as string;
    expect(body.length).toBeLessThanOrEqual(48_000 + 200);
    expect(body.match(/未全文注入/g)?.length ?? 0).toBeGreaterThan(20);
    // 优先级文件与最高优先级的小文件保持全文，最低优先级的先降级
    expect(body).toContain("The seal cannot break.");
    expect(body).toContain(`${"y".repeat(2900)}`);
    expect(body).toContain("## zz_note_41.md heading");
    expect(body).not.toMatch(/zz_note_41\.md heading\ny{10}/);
  });

  it("anchors the pack before the turn's user request and keeps it byte-stable across tool steps", async () => {
    let rules = "The seal cannot break.";
    const entry = (name: string) => ({ name, isFile: () => true, isDirectory: () => false });
    const fs = {
      readdirTypes: vi.fn(async (path: string) => path === "/books/b/story" ? [entry("book_rules.md")] : []),
      readFile: vi.fn(async () => rules),
    };
    const transform = createBookTruthContextTransform({ bookId: "b", booksDir: "/books", fs });
    const turn1 = user("Write chapter 5.");
    const step1 = await transform([turn1]);
    const assistant = { role: "assistant", content: [{ type: "text", text: "ok" }], timestamp: 2 } as unknown as AgentMessage;
    rules = "The seal broke in chapter 5."; // 本轮工具写了真值文件
    const step2 = await transform([turn1, assistant]);
    // 同一轮：不重读、不换包、只往后追加
    expect(step2.slice(0, step1.length)).toEqual(step1);
    expect(step2[0]).toBe(step1[0]);
    expect(fs.readFile).toHaveBeenCalledTimes(1);

    // 下一轮：内容变了 → 旧包换成固定占位，新包放在新请求之前
    const turn2 = user("Continue.");
    const next = await transform([turn1, assistant, turn2]);
    expect((next[0] as { content: string }).content).toContain("已被后文的更新版本取代");
    expect(next.at(-1)).toBe(turn2);
    expect((next.at(-2) as { content: string }).content).toContain("The seal broke in chapter 5.");

    // 再下一轮：内容未变 → 不重复注入，旧包留在原位
    const turn3 = user("And then?");
    const after = await transform([turn1, assistant, turn2, turn3]);
    expect(after.slice(0, next.length)).toEqual(next);
    expect(after.at(-1)).toBe(turn3);
    expect(after.filter(message => typeof (message as { content?: unknown }).content === "string"
      && ((message as { content: string }).content).includes("The seal broke")).length).toBe(1);
  });
});

describe("general history projection", () => {
  it("budgets the actual summary system prompt before issuing each summary request", async () => {
    const summarySystemPrompt = "Frozen host constraints. ".repeat(160);
    const messages = [user("Historical evidence. ".repeat(1500)), user("Current request")];
    const summarize = vi.fn(async (request: GeneralContextSummaryRequest) => {
      const actual = estimateTokens({ systemPrompt: summarySystemPrompt, messages: [user(JSON.stringify(request))] });
      expect(actual + request.maxSummaryTokens + 128).toBeLessThanOrEqual(3000);
      return "Confirmed historical evidence and still-active constraints.";
    });
    const context = createGeneralContextTransform({ summarySystemPrompt, summarize, commit: async () => undefined, estimateTokens, makeError });
    const result = await context.project(messages, { systemPrompt: "Fixed task", contextWindowTokens: 3000, reservedOutputTokens: 100 });
    expect(summarize.mock.calls.length).toBeGreaterThan(1);
    expect(result.at(-1)).toBe(messages.at(-1));
  });

  it("compacts long history while retaining the newest user request", async () => {
    const messages = [user(`old evidence ${"detail ".repeat(1600)}`), user("Continue the investigation.")];
    const summaries: GeneralContextSummaryRequest[] = [];
    const summarize = vi.fn(async (request: GeneralContextSummaryRequest) => {
      summaries.push(request);
      return "Prior evidence: the key was found; do not expose the witness.";
    });
    const commit = vi.fn(async () => undefined);
    const context = createGeneralContextTransform({
      summarize,
      commit,
      estimateTokens,
      makeError,
    });
    const projected = await context.project(messages, {
      systemPrompt: "Use the active user request.", contextWindowTokens: 2000, reservedOutputTokens: 100,
    });
    expect(projected.at(-1)).toBe(messages.at(-1));
    expect(JSON.stringify(projected)).not.toContain("detail detail detail");
    expect(JSON.stringify(projected)).toContain("Prior evidence");
    expect((messages[0] as Extract<AgentMessage, { role: "user" }>).content).toContain("detail detail");
    expect(summarize).toHaveBeenCalled();
    expect(commit).toHaveBeenCalledOnce();
  });

  it("leaves the full request usable when the selected model has no known window", async () => {
    const messages = [user(`long current task ${"instruction ".repeat(3000)}`)];
    const summarize = vi.fn(async () => "should not run");
    const context = createGeneralContextTransform({ summarize, commit: async () => undefined, estimateTokens, makeError });
    const projected = await context.project(messages, {
      systemPrompt: "Keep going.", contextWindowTokens: 0, reservedOutputTokens: 1024,
    });
    expect(projected).toBe(messages);
    expect(summarize).not.toHaveBeenCalled();
  });

  it("reserves caller-injected fixed input before deciding whether history fits", async () => {
    const messages = [user(`old ${"detail ".repeat(600)}`), user("Continue.")];
    const summarize = vi.fn(async () => "Prior evidence summary.");
    const context = createGeneralContextTransform({ summarize, commit: async () => undefined, estimateTokens, makeError });
    const budget = { systemPrompt: "Fixed", contextWindowTokens: 2000, reservedOutputTokens: 100 };
    expect(await context.project(messages, budget)).toBe(messages);
    expect(summarize).not.toHaveBeenCalled();
    await context.project(messages, { ...budget, fixedInputTokens: 1200 });
    expect(summarize).toHaveBeenCalled();
  });

  it("does not pay for the same failing summary on every tool step", async () => {
    const summarize = vi.fn(async () => { throw new Error("provider down"); });
    const context = createGeneralContextTransform({ summarize, commit: async () => undefined, estimateTokens, makeError });
    const budget = { systemPrompt: "Fixed", contextWindowTokens: 2000, reservedOutputTokens: 100 };
    const history = [user(`old ${"detail ".repeat(1600)}`), user("Continue.")];
    expect(await context.project(history, budget)).toEqual([history.at(-1)]);
    const step = (extra: number) => [...history, ...Array.from({ length: extra }, (_, i) => user(`step ${i}`))];
    expect(await context.project(step(2), budget)).toEqual([step(2).at(-1)]);
    expect(await context.project(step(4), budget)).toEqual([step(4).at(-1)]);
    expect(summarize).toHaveBeenCalledTimes(1);
    expect(await context.project(step(6), budget)).toEqual([step(6).at(-1)]);
    expect(summarize).toHaveBeenCalledTimes(2);
  });
});
