import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const EMPTY_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const {
  agentInstances,
  runShortFictionProductionMock,
  runInteractiveFilmCreationMock,
} = vi.hoisted(() => ({
  agentInstances: [] as any[],
  runShortFictionProductionMock: vi.fn(async (_options: Record<string, unknown>) => ({
    storyId: "story-en",
    outlinePath: "shorts/story-en/outline/v002.md",
    outlineReviewPath: "shorts/story-en/reviews/outline-v001.md",
    draftReviewPath: "shorts/story-en/reviews/draft-v001.md",
    finalMarkdownPath: "shorts/story-en/final/story.md",
    finalJsonPath: "shorts/story-en/final/story.json",
    salesPackagePath: "shorts/story-en/final/sales.md",
    coverPromptPath: "shorts/story-en/final/cover-prompt.md",
    coverImagePath: "shorts/story-en/final/cover.png",
  })),
  runInteractiveFilmCreationMock: vi.fn(async (_options: Record<string, unknown>) => ({
    projectId: "film-en",
    specPath: "interactive-films/film-en/spec.md",
    storyGraphPath: "interactive-films/film-en/story-graph.json",
    storyTreePath: "interactive-films/film-en/story-tree.md",
    flagsPath: "interactive-films/film-en/flags.md",
    scriptPath: "interactive-films/film-en/script.md",
    storyboardPath: "interactive-films/film-en/storyboard.md",
    imagePromptsPath: "interactive-films/film-en/image-prompts.md",
    assetsManifestPath: "interactive-films/film-en/assets.json",
  })),
}));

vi.mock("../pipeline/short-fiction-runner.js", async () => {
  const actual = await vi.importActual<any>("../pipeline/short-fiction-runner.js");
  return { ...actual, runShortFictionProduction: runShortFictionProductionMock };
});

vi.mock("../pipeline/script-storyboard-runner.js", async () => {
  const actual = await vi.importActual<any>("../pipeline/script-storyboard-runner.js");
  return {
    ...actual,
    runInteractiveFilmCreation: runInteractiveFilmCreationMock,
  };
});

vi.mock("@earendil-works/pi-agent-core", async () => {
  const actual = await vi.importActual<any>("@earendil-works/pi-agent-core");
  class SpyAgent extends actual.Agent {
    constructor(options: any) {
      super(options);
      agentInstances.push(this);
    }
  }
  return { ...actual, Agent: SpyAgent };
});

vi.mock("@earendil-works/pi-ai/compat", async () => {
  const actual = await vi.importActual<any>("@earendil-works/pi-ai/compat");
  const streamSimple = vi.fn((_model: any, _context: any) => {
    const stream = actual.createAssistantMessageEventStream();
    stream.push({
      type: "done",
      reason: "stop",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "ok" }],
        api: "anthropic-messages",
        provider: "anthropic",
        model: "fake",
        usage: EMPTY_USAGE,
        stopReason: "stop",
        timestamp: Date.now(),
      },
    });
    return stream;
  });
  return {
    ...actual,
    streamSimple,
    getEnvApiKey: vi.fn(() => "fake-key"),
  };
});

import {
  createInteractiveFilmCreationTool,
  createPlayEditTool,
  createPlayReviseTool,
  createPlayStepTool,
  createProposeActionTool,
  createShortFictionRunTool,
} from "../agent/agent-tools.js";
import { runAgentSession } from "../agent/agent-session.js";
import { PlayStore } from "../play/play-store.js";

function toolText(result: { content: Array<{ type: string; text?: string }> }): string {
  const block = result.content[0];
  return block?.type === "text" ? block.text ?? "" : "";
}

describe("agent tools language wiring (en parity)", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "agent-tools-en-"));
    agentInstances.length = 0;
    runShortFictionProductionMock.mockClear();
    runInteractiveFilmCreationMock.mockClear();
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("passes language 'en' from short_fiction_run to the short fiction runner", async () => {
    const pipeline = { createAgentContext: vi.fn(() => ({})) };
    const tool = createShortFictionRunTool(pipeline as never, root, { language: "en" });

    await tool.execute("short-en-1", { direction: "office revenge thriller" } as any);

    expect(runShortFictionProductionMock).toHaveBeenCalledTimes(1);
    expect(runShortFictionProductionMock.mock.calls[0]![0]).toMatchObject({ language: "en" });
  });

  it("persists English short language and word length in the confirmation payload", async () => {
    const result = await createProposeActionTool("en").execute("propose-short-en", {
      action: "short_run",
      instruction: "Write a complete English suspense short story.",
      shortRun: {
        direction: "an office suspense story about forged expense records",
        language: "en",
        chapters: 12,
        charsPerChapter: 650,
        cover: false,
      },
    } as any);

    expect(result.details).toMatchObject({
      kind: "proposed_action",
      actionPayload: {
        shortRun: {
          language: "en",
          charsPerChapter: 650,
        },
      },
    });
  });

  it("records the English session language when the model omits it from shortRun", async () => {
    const result = await createProposeActionTool("en").execute("propose-short-en-default", {
      action: "short_run",
      instruction: "Write a complete English suspense short story.",
      shortRun: {
        direction: "an office suspense story about forged expense records",
        chapters: 12,
        charsPerChapter: 650,
        cover: false,
      },
    } as any);

    expect(result.details).toMatchObject({
      actionPayload: { shortRun: { language: "en" } },
    });
  });

  it("lets an explicit shortRun.language=en override the zh session default in the confirmation payload", async () => {
    const result = await createProposeActionTool("zh").execute("propose-short-zh-en", {
      action: "short_run",
      instruction: "用户在中文对话里要求写一篇英文办公室悬疑短篇",
      shortRun: {
        direction: "an English office suspense story about forged expense records",
        language: "en",
        chapters: 12,
        charsPerChapter: 650,
        cover: false,
      },
    } as any);

    expect(result.details).toMatchObject({
      kind: "proposed_action",
      actionPayload: {
        shortRun: {
          language: "en",
          charsPerChapter: 650,
        },
      },
    });
  });

  it("does not inject a zh charsPerChapter default when a zh session confirms an en short", async () => {
    const result = await createProposeActionTool("zh").execute("propose-short-zh-en-no-length", {
      action: "short_run",
      instruction: "用户在中文对话里要求写一篇英文短篇，未指定每章字数",
      shortRun: {
        direction: "an English office suspense story",
        language: "en",
        cover: false,
      },
    } as any);

    const shortRun = (result.details as any).actionPayload.shortRun;
    expect(shortRun.language).toBe("en");
    expect(shortRun.charsPerChapter).toBeUndefined();

    const pipeline = { createAgentContext: vi.fn(() => ({})) };
    const tool = createShortFictionRunTool(pipeline as never, root, {
      language: "zh",
      actionPayload: { shortRun } as any,
    });
    await tool.execute("short-zh-en-no-length", { direction: "fallback direction" } as any);

    const runnerOptions = runShortFictionProductionMock.mock.calls[0]![0] as any;
    expect(runnerOptions.language).toBe("en");
    expect(runnerOptions.charsPerChapter).toBeUndefined();
  });

  it("documents in the shortRun.language schema that the output language may differ from the conversation language", () => {
    const parameters = createProposeActionTool("zh").parameters as any;
    const description = parameters.properties.shortRun.properties.language.description as string;
    expect(description).toMatch(/output language/i);
    expect(description).toMatch(/differ from the conversation language/i);
  });

  it("lets the confirmed short payload override the project language", async () => {
    const pipeline = { createAgentContext: vi.fn(() => ({})) };
    const tool = createShortFictionRunTool(pipeline as never, root, {
      language: "zh",
      actionPayload: {
        shortRun: {
          direction: "an English office thriller",
          language: "en",
          chapters: 12,
          charsPerChapter: 650,
          cover: false,
        },
      } as any,
    });

    await tool.execute("short-payload-en", { direction: "fallback direction" } as any);

    expect(runShortFictionProductionMock.mock.calls[0]![0]).toMatchObject({
      language: "en",
      charsPerChapter: 650,
    });
  });

  it("keeps short_fiction_run language undefined by default so the runner falls back to zh", async () => {
    const pipeline = { createAgentContext: vi.fn(() => ({})) };
    const tool = createShortFictionRunTool(pipeline as never, root);

    await tool.execute("short-zh-1", { direction: "女频短篇 婚姻背叛 证据反杀" } as any);

    expect(runShortFictionProductionMock).toHaveBeenCalledTimes(1);
    expect((runShortFictionProductionMock.mock.calls[0]![0] as any).language).toBeUndefined();
  });

  it("passes language 'en' from the interactive-film tool to its runner", async () => {
    const pipeline = { createAgentContext: vi.fn(() => ({})) };

    await createInteractiveFilmCreationTool(pipeline as never, root, { language: "en" })
      .execute("film-en-1", { title: "Night Shift", instruction: "make it interactive" } as any);

    expect(runInteractiveFilmCreationMock.mock.calls[0]![0]).toMatchObject({ language: "en" });
  });

  it("runs standalone production tools inside the pipeline abort scope", async () => {
    const runWithAbortSignal = vi.fn(async (_signal: AbortSignal | undefined, task: () => Promise<unknown>) => task());
    const pipeline = {
      createAgentContext: vi.fn(() => ({})),
      runWithAbortSignal,
    };
    const controller = new AbortController();

    await createShortFictionRunTool(pipeline as never, root)
      .execute("short-abort-1", { direction: "女频短篇 婚姻背叛 证据反杀" } as any, controller.signal);
    await createInteractiveFilmCreationTool(pipeline as never, root)
      .execute("film-abort-1", { title: "Night Shift", instruction: "make it interactive" } as any, controller.signal);

    expect(runWithAbortSignal).toHaveBeenCalledTimes(2);
    expect(runWithAbortSignal.mock.calls.every(([signal]) => signal === controller.signal)).toBe(true);
    expect(runShortFictionProductionMock.mock.calls[0]![0]).toMatchObject({ signal: controller.signal });
  });

  it("exposes short_fiction_run with en language in a confirmed en short session", async () => {
    const model = { provider: "x", id: "y", api: "anthropic-messages" } as any;
    const pipeline = { createAgentContext: vi.fn(() => ({})) } as any;

    try {
      await runAgentSession(
        {
          sessionId: "short-en-session",
          bookId: null,
          sessionKind: "short",
          actionSource: "button",
          requestedIntent: "short_run",
          language: "en",
          pipeline,
          projectRoot: root,
          model,
        },
        "hi",
      );

      const tool = agentInstances[0].state.tools.find((entry: any) => entry.name === "short_fiction_run");
      expect(tool).toBeTruthy();
      await tool.execute("short-en-session-1", { direction: "office revenge thriller" });
      expect(runShortFictionProductionMock.mock.calls[0]![0]).toMatchObject({ language: "en" });
    } finally {

    }
  });

  it("returns English no-world guidance from play tools in en sessions and keeps zh by default", async () => {
    const pipeline = { createAgentContext: vi.fn(() => ({})) };

    const enEdit = await createPlayEditTool(root, "play-none", "en").execute("play-edit-en", {} as any);
    expect(toolText(enEdit)).toContain("no interactive world to edit");
    const zhEdit = await createPlayEditTool(root, "play-none").execute("play-edit-zh", {} as any);
    expect(toolText(zhEdit)).toContain("还没有可编辑的互动世界");

    const enStep = await createPlayStepTool(pipeline as never, root, "play-none", { language: "en" })
      .execute("play-step-en", { input: "look around" } as any);
    expect(toolText(enStep)).toContain("no interactive world to advance");
    const zhStep = await createPlayStepTool(pipeline as never, root, "play-none")
      .execute("play-step-zh", { input: "观察四周" } as any);
    expect(toolText(zhStep)).toContain("还没有可推进的互动世界");

    const enRevise = await createPlayReviseTool(pipeline as never, root, "play-none", { language: "en" })
      .execute("play-revise-en", { action: "regenerate_last" } as any);
    expect(toolText(enRevise)).toContain("no interactive world to redo");
    const zhRevise = await createPlayReviseTool(pipeline as never, root, "play-none")
      .execute("play-revise-zh", { action: "regenerate_last" } as any);
    expect(toolText(zhRevise)).toContain("还没有可重做的互动世界");
  });

  it("uses the play world language for play_edit and play_revise runtime feedback", async () => {
    const store = new PlayStore(root);
    await store.createWorld({
      id: "play-en-world",
      title: "Rainy Flatshare",
      premise: "I just moved into a flatshare.",
      mode: "open",
      worldContract: "Time advances with action semantics.",
      visualContract: "Cold rainy light, no game UI.",
      language: "en",
    });
    await store.ensureRun("play-en-world", "main");

    const editResult = await createPlayEditTool(root, "play-en-world", "en").execute("play-edit-en-world", {
      playerPersona: "A new tenant who wants to trace the blackout night.",
    } as any);
    expect(toolText(editResult)).toBe("Interactive world settings updated.");

    const pipeline = { createAgentContext: vi.fn(() => ({})) };
    const reviseResult = await createPlayReviseTool(pipeline as never, root, "play-en-world", { language: "en" })
      .execute("play-revise-en-world", { action: "restore_variant" } as any);
    expect(toolText(reviseResult)).toContain("requires both turn and variantId");
    expect(toolText(reviseResult)).not.toMatch(/[一-鿿]/);
  });
});
