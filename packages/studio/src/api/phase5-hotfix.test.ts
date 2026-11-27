import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __setS3ForTest, query } from "@skoob/core/db";
import { fakeS3 } from "../../../core/src/__tests__/helpers/fake-s3.js";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
// truth 路由读真实门面（持久层单例），种子经同一扇门写入。
const coreActualSeed = await vi.importActual<typeof import("@skoob/core")>("@skoob/core");
const seedFs = coreActualSeed.bookFs;
const seedBookFsRead = async () => coreActualSeed.bookFs;
let seedStoryDir = "";
const seedWrite = (rel: string, content: string) => seedFs.writeFile(join(seedStoryDir, rel), content);
import { join } from "node:path";
import { tmpdir } from "node:os";

// ---------------------------------------------------------------------------
// Phase 5 hotfix 1 — Studio truth-file endpoints must reach the authoritative
// outline/* and roles/** paths and refuse path traversal.
// ---------------------------------------------------------------------------

const createLLMClientMock = vi.fn(() => ({}));
const chatCompletionMock = vi.fn();
const loadProjectConfigMock = vi.fn();
const logger = {
  child: () => logger,
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
};

vi.mock("@skoob/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@skoob/core")>();

  class MockStateManager {
    constructor(private readonly root: string) {}
    async listBooks(): Promise<string[]> {
      return [];
    }
    async loadBookConfig(): Promise<never> {
      throw new Error("not implemented");
    }
    async loadChapterIndex(): Promise<[]> {
      return [];
    }
    async getNextChapterNumber(): Promise<number> {
      return 1;
    }
    bookDir(id: string): string {
      return join(this.root, "books", id);
    }
  }

  class MockPipelineRunner {
    constructor(_config: unknown) {}
    initBook = vi.fn();
    runRadar = vi.fn();
  }

  class MockScheduler {
    constructor(_config: unknown) {}
    async start(): Promise<void> { /* noop */ }
    stop(): void { /* noop */ }
    get isRunning(): boolean { return false; }
  }

  // Real isNewLayoutBook — needs filesystem access for per-book detection
  async function isNewLayoutBook(bookDir: string): Promise<boolean> {
    const { access: accessFs } = await import("node:fs/promises");
    const { join: joinPath } = await import("node:path");
    try {
      await accessFs(joinPath(bookDir, "story", "outline", "story_frame.md"));
      return true;
    } catch {
      return false;
    }
  }

  /*
   * 先摊开真实现，再覆盖要替换的那几个。
   *
   * 原来是**白名单**：只列出用到的符号。代价是 core 的导出面一变就会漏 ——
   * 而漏掉的符号在别处被 `.optional()` 之类一碰就抛，报错离原因十万八千里
   * （天魔从 core 转出口 schema，漏一个就整条 import 链挂掉，一个文件全红）。
   * `importOriginal()` 本来就已经把整个模块求值过了，摊开不多花代价。
   */
  return {
    ...actual,
    StateManager: MockStateManager,
    PipelineRunner: MockPipelineRunner,
    Scheduler: MockScheduler,
    isNewLayoutBook,
    // Real frontmatter parser — the truth GET uses it to split YAML frontmatter
    // from prose body. It is a pure function, so reuse the real implementation.
    tryParseBookRulesFrontmatter: actual.tryParseBookRulesFrontmatter,
    createLLMClient: createLLMClientMock,
    createLogger: vi.fn(() => logger),
    computeAnalytics: vi.fn(() => ({})),
    isSafeBookId: actual.isSafeBookId,
    // server.ts 用它推导 creation-loop 预算的 maxAttemptsPerStep；
    // 这个 mock 是白名单式的，不透传就会在 createStudioServer 里取到 undefined。
    PROVIDER_TRANSIENT_RETRY_COUNT: actual.PROVIDER_TRANSIENT_RETRY_COUNT,
    createGutendexSourceProvider: actual.createGutendexSourceProvider,
    chatCompletion: chatCompletionMock,
    loadProjectConfig: loadProjectConfigMock,
    GLOBAL_ENV_PATH: join(tmpdir(), "skoob-global.env"),
  };
});

// 七步编排 runtime 依赖 SQLite 持久化与真实 harness;这些测试只验证
// server 层的 truth 文件/建书流程,不推进七步,按 engine-routes 同款方式隔离。
vi.mock("./creation-loop-routes.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./creation-loop-routes.js")>();
  const { Hono } = await import("hono");
  return {
    ...actual,
    createCreationLoopRuntime: () => ({
      app: new Hono(),
      service: {
        start: async () => ({
          loopId: "creation-mocked",
          bookId: "book-mocked",
          status: "running",
          steps: [],
        }),
      },
    }),
    creationLoopId: (bookId: string) => `creation-${bookId}`,
  };
});

const projectConfig = {
  name: "studio-hotfix-test",
  version: "0.1.0",
  language: "zh" as const,
  llm: {
    provider: "openai",
    baseUrl: "https://api.example.com/v1",
    apiKey: "sk-test",
    model: "gpt-5.4",
    temperature: 0.7,
    maxTokens: 4096,
    stream: false,
  },
  daemon: {
    schedule: { radarCron: "0 */6 * * *", writeCron: "*/15 * * * *" },
    maxConcurrentBooks: 1,
    chaptersPerCycle: 1,
    retryDelayMs: 30000,
    cooldownAfterChapterMs: 0,
    maxChaptersPerDay: 50,
  },
  modelOverrides: {},
  notify: [],
};

const TEST_AUTH = { Authorization: "Bearer test-token", "X-Skoob-User": "1" };

async function seedBookOwner(bookId: string): Promise<void> {
  await query(
    `INSERT INTO book (slug, title, config, owner_user_id)
     VALUES ($1, $1, '{}'::jsonb, '1')
     ON CONFLICT (slug) DO UPDATE SET owner_user_id = EXCLUDED.owner_user_id`,
    [bookId],
  );
}

function cloneProjectConfig(): typeof projectConfig {
  return structuredClone(projectConfig);
}

describe("Phase 5 hotfix 1 — Studio truth file endpoints", () => {
  let root: string;
  let bookDir: string;
  let storyDir: string;

  beforeEach(async () => {
  __setS3ForTest(fakeS3() as never);
    root = await mkdtemp(join(tmpdir(), "studio-hotfix-"));
    await writeFile(join(root, "skoob.json"), JSON.stringify(projectConfig, null, 2), "utf-8");
    bookDir = join(root, "books", "hotfix-book");
    storyDir = join(bookDir, "story");
    seedStoryDir = storyDir;
    await mkdir(join(storyDir, "outline"), { recursive: true });
    await mkdir(join(storyDir, "roles/主要角色"), { recursive: true });
    await mkdir(join(storyDir, "roles/次要角色"), { recursive: true });
    await seedBookOwner("hotfix-book");
    loadProjectConfigMock.mockReset();
    loadProjectConfigMock.mockResolvedValue(cloneProjectConfig());
  });

  afterEach(async () => {
  __setS3ForTest(null);
    await rm(root, { recursive: true, force: true });
  });

  it("serves outline/story_frame.md content (Phase 5 authoritative path)", async () => {
    await seedWrite("outline/story_frame.md",
      "---\nversion: \"1.0\"\n---\n\n# Frame prose",
      "utf-8",
    );
    const { createStudioServer } = await import("./server.js");
    const app = createStudioServer(cloneProjectConfig() as never, root);

    const response = await app.request(
      "http://localhost/api/v1/books/hotfix-book/truth/outline/story_frame.md",
      { headers: TEST_AUTH },
    );
    expect(response.status).toBe(200);
    const body = await response.json() as { file: string; content: string };
    expect(body.file).toBe("outline/story_frame.md");
    expect(body.content).toContain("# Frame prose");
  }, 10_000);

  it("parses story_frame.md YAML frontmatter into structured fields + prose body", async () => {
    await seedWrite("outline/story_frame.md",
      [
        "---",
        "version: \"1.0\"",
        "protagonist:",
        "  name: 陈烬",
        "genreLock:",
        "  primary: 都市悬疑",
        "prohibitions:",
        "  - 不写穿越",
        "---",
        "",
        "# 世界观",
        "潮湿的港口城市。",
      ].join("\n"),
      "utf-8",
    );
    const { createStudioServer } = await import("./server.js");
    const app = createStudioServer(cloneProjectConfig() as never, root);

    const response = await app.request(
      "http://localhost/api/v1/books/hotfix-book/truth/outline/story_frame.md",
      { headers: TEST_AUTH },
    );
    expect(response.status).toBe(200);
    const body = await response.json() as {
      content: string;
      body?: string;
      frontmatter?: { protagonist?: { name?: string }; genreLock?: { primary?: string }; prohibitions?: string[] };
    };
    // Raw content stays intact (editor round-trips it unchanged).
    expect(body.content).toContain("---");
    expect(body.content).toContain("protagonist:");
    // Structured fields surface for friendly cards.
    expect(body.frontmatter?.protagonist?.name).toBe("陈烬");
    expect(body.frontmatter?.genreLock?.primary).toBe("都市悬疑");
    expect(body.frontmatter?.prohibitions).toEqual(["不写穿越"]);
    // Body is the prose with the frontmatter stripped — no raw YAML keys.
    expect(body.body).toContain("潮湿的港口城市");
    expect(body.body).not.toContain("protagonist:");
  });

  it("returns no frontmatter for a file without a YAML block (plain prose stays plain)", async () => {
    await seedWrite("outline/volume_map.md", "# 卷纲\n第一卷：开端。", "utf-8");
    const { createStudioServer } = await import("./server.js");
    const app = createStudioServer(cloneProjectConfig() as never, root);

    const response = await app.request(
      "http://localhost/api/v1/books/hotfix-book/truth/outline/volume_map.md",
      { headers: TEST_AUTH },
    );
    expect(response.status).toBe(200);
    const body = await response.json() as { content: string; frontmatter?: unknown; body?: string };
    expect(body.content).toContain("第一卷");
    expect(body.frontmatter).toBeUndefined();
    expect(body.body).toBeUndefined();
  });

  it("serves roles/主要角色/<name>.md content", async () => {
    await seedWrite("roles/主要角色/主角甲.md",
      "# 主角甲\n核心标签：沉默",
      "utf-8",
    );
    const { createStudioServer } = await import("./server.js");
    const app = createStudioServer(cloneProjectConfig() as never, root);

    const response = await app.request(
      "http://localhost/api/v1/books/hotfix-book/truth/roles/主要角色/主角甲.md",
      { headers: TEST_AUTH },
    );
    expect(response.status).toBe(200);
    const body = await response.json() as { file: string; content: string };
    expect(body.content).toContain("核心标签");
  });

  it("rejects path traversal attempts (..)", async () => {
    const { createStudioServer } = await import("./server.js");
    const app = createStudioServer(cloneProjectConfig() as never, root);

    // Encoded form — the :file{.+} pattern accepts this; resolveTruthFilePath
    // must reject the resolved path regardless.
    const response = await app.request(
      "http://localhost/api/v1/books/hotfix-book/truth/outline/..%2F..%2Fetc%2Fpasswd",
      { headers: TEST_AUTH },
    );
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "Invalid truth file" });
  });

  it("rejects files outside the whitelist", async () => {
    const { createStudioServer } = await import("./server.js");
    const app = createStudioServer(cloneProjectConfig() as never, root);

    // Unknown flat file
    const response1 = await app.request(
      "http://localhost/api/v1/books/hotfix-book/truth/random.md",
      { headers: TEST_AUTH },
    );
    expect(response1.status).toBe(400);

    // Unknown subdir
    const response2 = await app.request(
      "http://localhost/api/v1/books/hotfix-book/truth/outline/unknown.md",
      { headers: TEST_AUTH },
    );
    expect(response2.status).toBe(400);

    // roles/ with unknown tier
    const response3 = await app.request(
      "http://localhost/api/v1/books/hotfix-book/truth/roles/其他/x.md",
      { headers: TEST_AUTH },
    );
    expect(response3.status).toBe(400);
  });

  it("writes outline/story_frame.md via PUT", async () => {
    const { createStudioServer } = await import("./server.js");
    const app = createStudioServer(cloneProjectConfig() as never, root);

    const response = await app.request(
      "http://localhost/api/v1/books/hotfix-book/truth/outline/story_frame.md",
      {
        method: "PUT",
        headers: { "Content-Type": "application/json", ...TEST_AUTH },
        body: JSON.stringify({ content: "---\nversion: \"1.0\"\n---\n\n# Updated" }),
      },
    );
    expect(response.status).toBe(200);
    const saved = await (await seedBookFsRead()).readFile(join(storyDir, "outline/story_frame.md"), "utf-8");
    expect(saved).toContain("# Updated");
  });

  // Phase hotfix 3: en-locale role dirs (roles/major, roles/minor) must be
  // first-class — readable, writable, listable. Previously the runtime
  // could read them but Studio could not surface them.
  it("serves roles/major/<name>.md (en locale)", async () => {
    await mkdir(join(storyDir, "roles/major"), { recursive: true });
    await seedWrite("roles/major/Mara.md",
      "# Mara\nCore tag: stoic",
      "utf-8",
    );
    const { createStudioServer } = await import("./server.js");
    const app = createStudioServer(cloneProjectConfig() as never, root);

    const response = await app.request(
      "http://localhost/api/v1/books/hotfix-book/truth/roles/major/Mara.md",
      { headers: TEST_AUTH },
    );
    expect(response.status).toBe(200);
    const body = await response.json() as { content: string };
    expect(body.content).toContain("Core tag");
  });

  it("writes roles/minor/<name>.md (en locale) via PUT", async () => {
    await mkdir(join(storyDir, "roles/minor"), { recursive: true });
    const { createStudioServer } = await import("./server.js");
    const app = createStudioServer(cloneProjectConfig() as never, root);

    const response = await app.request(
      "http://localhost/api/v1/books/hotfix-book/truth/roles/minor/Kit.md",
      {
        method: "PUT",
        headers: { "Content-Type": "application/json", ...TEST_AUTH },
        body: JSON.stringify({ content: "# Kit\nMinor ally" }),
      },
    );
    expect(response.status).toBe(200);
    const saved = await (await seedBookFsRead()).readFile(join(storyDir, "roles/minor/Kit.md"), "utf-8");
    expect(saved).toContain("Minor ally");
  });

  it("lists en-locale role dirs alongside zh-locale dirs", async () => {
    await mkdir(join(storyDir, "roles/major"), { recursive: true });
    await mkdir(join(storyDir, "roles/minor"), { recursive: true });
    await seedWrite("roles/major/Mara.md", "major", "utf-8");
    await seedWrite("roles/minor/Kit.md", "minor", "utf-8");
    await seedWrite("roles/主要角色/主角甲.md", "zh-major", "utf-8");

    const { createStudioServer } = await import("./server.js");
    const app = createStudioServer(cloneProjectConfig() as never, root);

    const response = await app.request("http://localhost/api/v1/books/hotfix-book/truth", { headers: TEST_AUTH });
    const body = await response.json() as { files: ReadonlyArray<{ name: string }> };
    const names = body.files.map((f) => f.name);
    expect(names).toContain("roles/major/Mara.md");
    expect(names).toContain("roles/minor/Kit.md");
    expect(names).toContain("roles/主要角色/主角甲.md");
  });

  it("lists outline/* and roles/**/*.md files in the truth browser", async () => {
    await seedWrite("outline/story_frame.md", "frame", "utf-8");
    await seedWrite("outline/volume_map.md", "map", "utf-8");
    await seedWrite("roles/主要角色/主角甲.md", "major", "utf-8");
    await seedWrite("roles/次要角色/朋友乙.md", "minor", "utf-8");
    await seedWrite("book_rules.md", "rules", "utf-8");
    const { createStudioServer } = await import("./server.js");
    const app = createStudioServer(cloneProjectConfig() as never, root);

    const response = await app.request("http://localhost/api/v1/books/hotfix-book/truth", { headers: TEST_AUTH });
    expect(response.status).toBe(200);
    const body = await response.json() as { files: ReadonlyArray<{ name: string }> };
    const names = body.files.map((f) => f.name).sort();
    expect(names).toContain("outline/story_frame.md");
    expect(names).toContain("outline/volume_map.md");
    expect(names).toContain("roles/主要角色/主角甲.md");
    expect(names).toContain("roles/次要角色/朋友乙.md");
    // story/ 下的普通 .md 一视同仁：没有「只读兼容层」这回事了
    expect(names).toContain("book_rules.md");
  });
});
