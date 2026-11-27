import { rm, writeFile } from "../state/book-fs.js";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __setS3ForTest } from "../db/source-store.js";
import { fakeS3 } from "./helpers/fake-s3.js";
import {
  EMPTY_CYCLE_PLAN_INPUT,
  EMPTY_TIANYAN_INPUT,
  readTianyanCyclePlanInput,
  readTianyanTrajectoryInput,
  renderTianyanContext,
  renderSimulationUndercurrent,
  renderTianyanCyclePlanContext,
} from "../creation-loop/tianyan-input.js";
import {
  createFoundationHandlers,
  type CreationFoundationPort,
} from "../creation-loop/foundation-adapter.js";
import { ArtifactStore } from "../workflow/artifact-store.js";
import { registerSimulationHooks, unregisterSimulationHooks } from "../creation-loop/simulation-hooks-registry.js";

/*
 * 工作流 id 每次跑都换：产物存在**共享的**对象存储里，不再是每个用例一个
 * 临时目录。id 写死的话跨文件并行的用例会往同一个键上写不同内容，
 * 报「already exists / failed persisted digest verification」，
 * 看起来像存储实现有并发 bug。
 */
let WF_ID = "";
beforeEach(() => {
  __setS3ForTest(fakeS3() as never); WF_ID = `test-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`; });
afterEach(() => {
  __setS3ForTest(null);
  unregisterSimulationHooks("book-1");
});

let simDir: string;

beforeEach(async () => {
  simDir = await mkdtemp(join(tmpdir(), "tianyan-input-"));
});

afterEach(async () => {
  await rm(simDir, { recursive: true, force: true });
});

describe("tianyan trajectory input", () => {
  it("loads outline paths, foreshadows and director events from sim dir", async () => {
    await writeFile(
      join(simDir, "trajectory.json"),
      JSON.stringify({
        outline_paths: [{ id: "harvest-path-1", summary: "主角发现副城主阴谋" }],
        foreshadows: [{ id: "pf-1", foreshadow_text: "副城主令牌", status: "progressing" }],
        character_trajectories: { "1": { "复仇": [{ round: 1, mean: 0.2 }] } },
        director_events: [{ id: "evt-1", event_text: "副城主当众揭穿主角身份", event_type: "revelation" }],
      }),
      "utf-8",
    );
    const input = readTianyanTrajectoryInput(simDir);
    expect(input.outlinePaths).toEqual([{ id: "harvest-path-1", summary: "主角发现副城主阴谋" }]);
    expect(input.foreshadows).toEqual([{ id: "pf-1", foreshadow_text: "副城主令牌", status: "progressing" }]);
    expect(input.characterTrajectories).toEqual({ "1": { "复仇": [{ round: 1, mean: 0.2 }] } });
    expect(input.directorEvents).toEqual([
      { id: "evt-1", event_text: "副城主当众揭穿主角身份", event_type: "revelation" },
    ]);
  });

  it("returns empty input when trajectory is missing or corrupt", async () => {
    expect(readTianyanTrajectoryInput(join(simDir, "missing"))).toEqual(EMPTY_TIANYAN_INPUT);
    await writeFile(join(simDir, "trajectory.json"), "{not-json", "utf-8");
    expect(readTianyanTrajectoryInput(simDir)).toEqual(EMPTY_TIANYAN_INPUT);
  });

  it("tolerates missing optional fields", async () => {
    await writeFile(join(simDir, "trajectory.json"), JSON.stringify({ outline_paths: [] }), "utf-8");
    const input = readTianyanTrajectoryInput(simDir);
    expect(input.outlinePaths).toEqual([]);
    expect(input.foreshadows).toEqual([]);
    expect(input.characterTrajectories).toEqual({});
  });

  it("renders a prompt context block with the non-canonical marker", async () => {
    const rendered = renderTianyanContext({
      outlinePaths: [{ id: "harvest-path-1", summary: "主角发现副城主阴谋" }],
      foreshadows: [{ id: "pf-1", foreshadow_text: "副城主令牌", status: "progressing" }],
      characterTrajectories: {},
      directorEvents: [{ id: "evt-1", event_text: "副城主当众揭穿主角身份", event_type: "revelation" }],
    });
    expect(rendered).toContain("# 天衍推演产物(供编排参考,非正史)");
    expect(rendered).toContain("harvest-path-1: 主角发现副城主阴谋");
    expect(rendered).toContain("pf-1(progressing): 副城主令牌");
    expect(rendered).toContain("evt-1(revelation): 副城主当众揭穿主角身份");
  });

  it("renders empty context for empty input", () => {
    expect(renderTianyanContext(EMPTY_TIANYAN_INPUT)).toBe("# 天衍推演产物(供编排参考,非正史)");
  });

  it("parses dm_log/board_log into undercurrent material and renders them", async () => {
    await writeFile(
      join(simDir, "trajectory.json"),
      JSON.stringify({
        dm_log: {
          twitter: [
            { dm_id: 1, sender: "林九", receiver: "魏惊鸿", content: "三更后城西粮仓见" },
            { dm_id: 2, sender: "魏惊鸿", receiver: "林九", content: "勿令人知" },
          ],
        },
        board_log: [
          { kind: "FACT", round: 3, agent_name: "林九", text: "粮仓守卫换防" },
          { kind: "CLAIM", round: 4, agent_name: "林九", text: "推进夜袭粮仓线" },
          { kind: "FAIL", round: 5, agent_name: "魏惊鸿", text: "散布谣言无水花" },
        ],
      }),
      "utf-8",
    );
    const input = readTianyanTrajectoryInput(simDir);
    expect(input.dmThreads).toEqual([
      { sender: "林九", receiver: "魏惊鸿", content: "三更后城西粮仓见" },
      { sender: "魏惊鸿", receiver: "林九", content: "勿令人知" },
    ]);
    expect(input.claims).toEqual([{ agent_name: "林九", text: "推进夜袭粮仓线" }]);
    // FAIL 对别的角色保密(仿真里只进本人底账),但规划师站在作者一侧:
    // 知道哪些线试过是死路,才不会把卷纲往死路上写(docs/plans/2026-10-01-memory-consumption-dev-checklist.md P0-2)。
    expect(input.fails).toEqual([{ agent_name: "魏惊鸿", text: "散布谣言无水花" }]);
    expect(input.facts).toEqual([{ agent_name: "林九", text: "粮仓守卫换防" }]);

    const rendered = renderTianyanContext(input);
    expect(rendered).toContain("## 暗线·私信往来");
    expect(rendered).toContain("林九 → 魏惊鸿: 三更后城西粮仓见");
    expect(rendered).toContain("## 角色行动线");
    expect(rendered).toContain("林九: 推进夜袭粮仓线");
    expect(rendered).toContain("## 已证伪的剧情线");
    expect(rendered).toContain("魏惊鸿: 散布谣言无水花");
    expect(rendered).toContain("## 仿真确认的世界事实");

    // 阶段仿真(卷前/章前)写在自己的目录:同一套块由 renderSimulationUndercurrent 读出来附给写作。
    const undercurrent = renderSimulationUndercurrent(simDir);
    expect(undercurrent).toContain("# 本场推演的暗线与底账");
    expect(undercurrent).toContain("林九 → 魏惊鸿: 三更后城西粮仓见");
    expect(undercurrent).toContain("魏惊鸿: 散布谣言无水花");
    expect(undercurrent).not.toContain("天衍推演产物");
  });

  it("阶段目录没有产物时不附任何块", () => {
    expect(renderSimulationUndercurrent(join(simDir, "missing"))).toBe("");
  });
});

describe("foundation adapter tianyan injection", () => {
  it("injects tianyan_context into the outline request when tianyanSimDir is set", async () => {
    // 统一体系B1/B2:仿真素材经 simulation hooks 注册表注入(server 读 trajectory.json,
    // 单测用 hook 桩代替),adapter 负责把素材注入 outline 请求的 tianyan_context。
    registerSimulationHooks("book-1", {
      preOutlineSimulation: async () => "harvest-path-1: 主角发现副城主阴谋",
    });
    await writeFile(
      join(simDir, "trajectory.json"),
      JSON.stringify({
        outline_paths: [{ id: "harvest-path-1", summary: "主角发现副城主阴谋" }],
      }),
      "utf-8",
    );
    const generateOutline = vi.fn(async () => ({
      output: { volumeMap: "第一卷:立足边城", pendingHooks: "副城主令牌" },
      usage: { tokens: 10, costUsd: 0 },
    }));
    const port: CreationFoundationPort = {
      async generateWorldview() {
        return { output: { storyFrame: "世界", bookRules: "规则" }, usage: { tokens: 1, costUsd: 0 } };
      },
      async generateTitleSynopsis() {
        return { output: { title: "少城主", synopsis: "复仇" }, usage: { tokens: 1, costUsd: 0 } };
      },
      generateOutline,
      async generateCharacters() {
        return { output: { roles: [] }, usage: { tokens: 1, costUsd: 0 } };
      },
    };
    const handlers = createFoundationHandlers(port);
    const artifacts = new ArtifactStore(join(simDir, "artifacts"));

    await handlers.outline({
      context: {
        workflowId: `${WF_ID}-loop-1`,
        stepId: "outline",
        attempt: 1,
        signal: new AbortController().signal,
        artifacts,
        recordUsage: vi.fn(),
      },
      input: {
        bookId: "book-1",
        platform: "qidian",
        language: "zh",
        inspiration: "少城主隐忍复仇",
        genreId: "玄幻",
        style: "",
        templateIds: [],
        targetChapters: 2,
        chapterWordCount: 3000,
        tianyanSimDir: simDir,
      },
      confirmedOutputs: {
        worldview: { storyFrame: "世界", bookRules: "规则" },
        title_synopsis: { title: "少城主", synopsis: "复仇" },
      },
    });

    const request = generateOutline.mock.calls[0]?.[0];
    expect(request?.input.tianyan_context).toContain("harvest-path-1: 主角发现副城主阴谋");
  });

  it("enhances the tianyan graph after worldview/outline/character outputs", async () => {
    registerSimulationHooks("book-1", {
      preOutlineSimulation: async () => "仿真素材:边城冲突升级",
    });
    const enhanceGraph = vi.fn(async () => undefined);
    const port: CreationFoundationPort = {
      async generateWorldview() {
        return { output: { storyFrame: "边城灵脉苏醒", bookRules: "灵根定上限" }, usage: { tokens: 1, costUsd: 0 } };
      },
      async generateTitleSynopsis() {
        return { output: { title: "少城主", synopsis: "复仇" }, usage: { tokens: 1, costUsd: 0 } };
      },
      async generateOutline() {
        return { output: { volumeMap: "第一卷:立足边城", pendingHooks: "副城主令牌" }, usage: { tokens: 1, costUsd: 0 } };
      },
      async generateCharacters() {
        return {
          output: { roles: [{ tier: "major", name: "主角", content: "守脉人,忍隐复仇" }] },
          usage: { tokens: 1, costUsd: 0 },
        };
      },
    };
    const handlers = createFoundationHandlers(port, { enhanceGraph });
    const artifacts = new ArtifactStore(join(simDir, "artifacts"));
    const execution = (stepId: string, confirmedOutputs: Record<string, unknown>) => ({
      context: {
        workflowId: `${WF_ID}-loop-1`,
        stepId,
        attempt: 1,
        signal: new AbortController().signal,
        artifacts,
        recordUsage: vi.fn(),
      },
      input: {
        bookId: "book-1",
        platform: "qidian",
        language: "zh",
        inspiration: "少城主隐忍复仇",
        genreId: "玄幻",
        style: "",
        templateIds: [],
        targetChapters: 2,
        chapterWordCount: 3000,
        tianyanGraphId: "graph-1",
      },
      confirmedOutputs,
    });

    await handlers.worldview(execution("worldview", {}));
    // enhanceGraph 现在附带 bookId/stepType(活文档 NER 归属),文本带分节标题。
    expect(enhanceGraph).toHaveBeenCalledWith(expect.objectContaining({
      graphId: "graph-1",
      stepType: "worldview",
      text: expect.stringContaining("边城灵脉苏醒"),
    }));

    await handlers.outline(execution("outline", {
      worldview: { storyFrame: "边城灵脉苏醒", bookRules: "灵根定上限" },
      title_synopsis: { title: "少城主", synopsis: "复仇" },
    }));
    expect(enhanceGraph).toHaveBeenCalledWith(expect.objectContaining({
      graphId: "graph-1",
      text: expect.stringContaining("第一卷:立足边城"),
    }));

  });

  it("skips foundation graph enhance when no graphId is provided", async () => {
    const enhanceGraph = vi.fn(async () => undefined);
    const port: CreationFoundationPort = {
      async generateWorldview() {
        return { output: { storyFrame: "世界", bookRules: "规则" }, usage: { tokens: 1, costUsd: 0 } };
      },
      async generateTitleSynopsis() {
        return { output: { title: "t", synopsis: "s" }, usage: { tokens: 1, costUsd: 0 } };
      },
      async generateOutline() {
        return { output: { volumeMap: "v", pendingHooks: "h" }, usage: { tokens: 1, costUsd: 0 } };
      },
      async generateCharacters() {
        return { output: { roles: [] }, usage: { tokens: 1, costUsd: 0 } };
      },
    };
    const handlers = createFoundationHandlers(port, { enhanceGraph });
    const artifacts = new ArtifactStore(join(simDir, "artifacts"));
    await handlers.worldview({
      context: {
        workflowId: `${WF_ID}-loop-1`,
        stepId: "worldview",
        attempt: 1,
        signal: new AbortController().signal,
        artifacts,
        recordUsage: vi.fn(),
      },
      input: {
        bookId: "book-1",
        platform: "qidian",
        language: "zh",
        inspiration: "x",
        genreId: "玄幻",
        style: "",
        templateIds: [],
        targetChapters: 2,
        chapterWordCount: 3000,
      },
      confirmedOutputs: {},
    });
    expect(enhanceGraph).not.toHaveBeenCalled();
  });
});

describe("tianyan cycle plan input", () => {
  it("returns empty input when cycle_plan.json is missing or corrupt", () => {
    expect(readTianyanCyclePlanInput(join(simDir, "missing"))).toEqual(EMPTY_CYCLE_PLAN_INPUT);
  });

  it("parses cycle, chapters and active chapter from cycle_plan.json", async () => {
    await writeFile(
      join(simDir, "cycle_plan.json"),
      JSON.stringify({
        cycle: {
          id: "cycle-1",
          index: 1,
          title: "立足边城",
          target_word_count: 30000,
          chapter_range: "1-10",
          cycle_goal: "主角站稳脚跟并结识盟友",
          core_conflict: "守脉人与游侠对立",
          start_state: "孤身入城",
          end_state: "建立据点",
          escalations: ["小冲突", "试探", "对决"],
          midpoint_reversal: "盟友背叛",
          climax: "夜袭北岭",
          settlement: "守住据点",
          next_hook: "神秘信物",
        },
        chapters: [
          {
            id: "ch-1",
            chapter_num: 1,
            title: "入城",
            role_in_cycle: "铺垫",
            summary: "主角入城并首次接触灵脉异变",
            purpose: "引入",
            core_event: "灵脉苏醒",
            state_delta: "入城",
            ending_hook: "countdown",
            next_chapter_bridge: "探查",
          },
        ],
        active_chapter: {
          chapter_id: "ch-1",
          chapter_num: 1,
          purpose: "引入主角与世界观",
          pov: "主角",
          opening_hook: "灵脉苏醒之夜",
          five_part_arc: [
            { stage: 1, cause: "入城", action: "探查", consequence: "发现异变" },
            { stage: 2, cause: "异变", action: "求援", consequence: "遇险" },
            { stage: 3, cause: "遇险", action: "抵抗", consequence: "脱险" },
            { stage: 4, cause: "脱险", action: "追查", consequence: "线索" },
            { stage: 5, cause: "线索", action: "抉择", consequence: "入局" },
          ],
          scenes: [
            { beat: "入城", characters: ["主角"], location: "城门", outcome: "安顿" },
          ],
          protagonist_reaction: "警惕",
          bystander_feedback: "议论",
          reversal: "信物失窃",
          payoff: "确认灵脉",
          gain_review: "获得线索",
          state_changes: ["入城", "持信物"],
          foreshadow: null,
          ending_hook: "mysterious_item",
          hook_reason: "信物引出下一章",
        },
      }),
      "utf-8",
    );

    const input = readTianyanCyclePlanInput(simDir);
    expect(input.cycle?.title).toBe("立足边城");
    expect(input.cycle?.core_conflict).toBe("守脉人与游侠对立");
    expect(input.chapters).toHaveLength(1);
    expect(input.chapters[0]?.summary).toContain("灵脉异变");
    expect(input.activeChapter?.pov).toBe("主角");
    expect(input.activeChapter?.five_part_arc).toHaveLength(5);
    expect(input.activeChapter?.scenes[0]?.location).toBe("城门");
  });

  it("renders cycle plan context for the planner prompt", () => {
    const rendered = renderTianyanCyclePlanContext({
      cycle: {
        title: "立足边城",
        cycle_goal: "站稳脚跟",
        core_conflict: "对立",
        start_state: "孤身",
        end_state: "据点",
        escalations: ["小冲突"],
        midpoint_reversal: "背叛",
        climax: "夜袭",
        settlement: "守住",
        next_hook: "信物",
      },
      chapters: [
        { chapter_num: 1, title: "入城", role_in_cycle: "铺垫", summary: "入城接触异变", core_event: "灵脉苏醒", ending_hook: "countdown" },
      ],
      activeChapter: {
        chapter_num: 1,
        purpose: "引入",
        pov: "主角",
        opening_hook: "苏醒之夜",
        five_part_arc: [],
        scenes: [{ beat: "入城", characters: ["主角"], location: "城门", outcome: "安顿" }],
        payoff: "确认灵脉",
        state_changes: ["入城"],
        ending_hook: "mysterious_item",
      },
    });
    expect(rendered).toContain("天衍循环卷推演");
    expect(rendered).toContain("循环卷「立足边城」");
    expect(rendered).toContain("当前章(第 1 章)章纲");
    expect(rendered).toContain("第 1 章《入城》");
  });

  it("renders empty context when cycle plan is empty", () => {
    expect(renderTianyanCyclePlanContext(EMPTY_CYCLE_PLAN_INPUT)).toBe("# 天衍循环卷推演（已推演卷纲）\n> 这是天衍 plot-loop 已推演确认的卷级骨架。本章规划必须遵守其中的卷目标、本章职责、章尾钩子与状态变化，不得另起一套卷纲；如与卷纲冲突，先满足推演卷纲，再向作者说明差异。");
  });
});
