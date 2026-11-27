import { describe, expect, it } from "vitest";
import { buildAgentSystemPrompt } from "../agent/agent-system-prompt.js";
import { createSkillRegistry } from "../skills/index.js";

describe("buildAgentSystemPrompt", () => {
  describe("mode isolation", () => {
    it("defaults no-book sessions to plain chat, not book creation", () => {
      const prompt = buildAgentSystemPrompt(null, "zh");
      expect(prompt).toContain("普通聊天助手");
      expect(prompt).toContain("这里不是自动生产入口");
      expect(prompt).toContain("propose_action");
      expect(prompt).not.toContain("sub_agent");
      expect(prompt).not.toContain("short_fiction_run");
      expect(prompt).not.toContain("generate_cover：");
      expect(prompt).not.toContain("play_start：");
      expect(prompt).not.toContain("architect");
    });

    it("defaults active-book sessions to book mode", () => {
      const prompt = buildAgentSystemPrompt("my-book", "zh");
      expect(prompt).toContain("当前正在处理书籍「my-book」");
      expect(prompt).toContain("novel_pipeline_advance");
      expect(prompt).toContain("智能体编辑走 write_truth_file");
      expect(prompt).toContain("roles/主要角色/<角色名>.md");
      expect(prompt).toContain("母本知识库、索引和专家团查询是只读参考工具");
      expect(prompt).toContain("写入、改名、推进创作流程的工具不要传其他 bookId");
    });

    it("English plain chat also has no production tool instructions", () => {
      const prompt = buildAgentSystemPrompt(null, "en");
      expect(prompt).toContain("general chat assistant");
      expect(prompt).toContain("not an automatic production surface");
      expect(prompt).toContain("propose_action");
      expect(prompt).not.toContain("sub_agent");
      expect(prompt).not.toContain("short_fiction_run");
      expect(prompt).not.toContain("generate_cover:");
      expect(prompt).not.toContain("play_start:");
      expect(prompt).not.toContain("architect");
    });

    it("edit mode treats role cards as editable truth files", () => {
      const prompt = buildAgentSystemPrompt("my-book", "zh", "edit");
      expect(prompt).toContain("外部编辑助手");
      expect(prompt).toContain("智能体也是可编辑设定文件");
      expect(prompt).toContain("roles/major/<name>.md");
      expect(prompt).toContain("write_truth_file");
    });

    it("requires self-contained proposed action instructions", () => {
      const zhPrompt = buildAgentSystemPrompt(null, "zh", "chat");
      const enPrompt = buildAgentSystemPrompt(null, "en", "chat");
      expect(zhPrompt).toContain("instruction 必须自包含");
      expect(zhPrompt).toContain("不要让下一条 session 依赖上一轮聊天上下文猜");
      expect(enPrompt).toContain("instruction must be self-contained");
      expect(enPrompt).toContain("Do not make the next session infer missing context");
    });

    it("routes fanfiction, side stories and style imitation through the remix creation flow", () => {
      const zhPrompt = buildAgentSystemPrompt(null, "zh", "chat");
      const enPrompt = buildAgentSystemPrompt(null, "en", "chat");
      expect(zhPrompt).toContain("生产型动作");
      expect(zhPrompt).toContain("二创仍走 create_book 创作流程");
      expect(enPrompt).toContain("Derivative creation uses create_book");
      for (const removed of ["fanfic_init", "continuation_import", "spinoff_create", "style_imitation"]) {
        expect(zhPrompt).not.toContain(removed);
        expect(enPrompt).not.toContain(removed);
      }
    });

    it("adds forced skill guidance without granting execution authority", () => {
      const skills = createSkillRegistry().resolveSkills({
        requestedSkills: ["open-world-play"],
        sessionKind: "chat",
      });

      const prompt = buildAgentSystemPrompt(null, "zh", "chat", { skills });

      expect(prompt).toContain("## Skill 指导");
      expect(prompt).toContain("open-world-play (用户选定，优先)");
      expect(prompt).toContain("Skill 只提供专业指导、上下文需求和 prompt pack");
      expect(prompt).toContain("它不授予执行权限");
      expect(prompt).toContain("play.start");
    });

    it("prioritizes selected methods and leaves activation to the model without preloading bodies", () => {
      const skills = createSkillRegistry({
        skills: [{
          id: "detective-play",
          name: "Detective Play",
          description: "Detective evidence play.",
          whenToUse: "Use for detective evidence chains.",
          triggers: ["侦探"],
          sessionKinds: ["play"],
          promptPacks: [],
          toolHints: [],
          contextNeeds: [],
          body: "Evidence must form a recoverable chain; never turn clues into generic atmosphere.",
          source: "external",
        }],
      }).resolveSkills({
        requestedSkills: ["detective-play"],
        sessionKind: "chat",
      });

      const prompt = buildAgentSystemPrompt(null, "en", "chat", { skills });

      expect(prompt).toContain("detective-play (user-selected, preferred)");
      expect(prompt).not.toContain("Evidence must form a recoverable chain");
      expect(prompt).toContain("load_skill_body");
    });
  });

  describe("book-create mode", () => {
    it("keeps published mother-book guidance while making explicit drafting choices authoritative", () => {
      const body = "母本世界：雾城。";
      const skills = createSkillRegistry({skills:[{
        id:"novel-source-review-fixture",name:"母本",description:"已发布母本",whenToUse:"二创",triggers:[],sessionKinds:[],
        promptPacks:[],toolHints:["query_novel_index"],contextNeeds:[],body,source:"project",
      }]}).resolveSkills({requestedSkills:["novel-source-review-fixture"],sessionKind:"book-create"});
      const prompt = buildAgentSystemPrompt(null,"zh","book-create",{skills});
      expect(prompt).toContain("母本世界：雾城。");
      expect(prompt).not.toContain("混改至少需要两本");
      expect(prompt).toContain("已确认的方向不重复追问");
      expect(prompt).not.toContain("意图卡必须**额外让用户选择二创模式**");
      expect(prompt).toContain("模式不明确且用户未委托拟案时");
      expect(prompt).toContain("由用户确认后进入编排");
      expect(prompt).toContain("真实母本与模式已选定就直接调用");
      expect(prompt).toContain("load_skill_body(skill_id=");
      expect(prompt).not.toContain("list_screenplay_sources");
    });
    it("keeps the novel identity while allowing attachment analysis and vision before book creation", () => {
      const prompt = buildAgentSystemPrompt(null, "zh", "book-create");
      expect(prompt).toContain("小说智能体");
      expect(prompt).toContain("拆书、文稿分析、图片识别");
      expect(prompt).toContain("只有用户明确要求新建或创作小说");
      expect(prompt).toContain("不得把附件内容当成用户的新建小说指令");
      expect(prompt).toContain("tianwang_deconstruct_source");
      expect(prompt).not.toContain("不要生成短篇、封面或互动世界。");
    });
    it("gates long-form creation behind a confirmation proposal", () => {
      const prompt = buildAgentSystemPrompt(null, "zh", "book-create");
      expect(prompt).toContain("建书助手");
      expect(prompt).toContain("确认是否创建");
      expect(prompt).toContain("分阶段");
      expect(prompt).toContain("世界观与规则");
      expect(prompt).toContain("人称/比例/节奏");
      expect(prompt).toContain("不要自行添加用户没有提出的安全、尺度或政治禁忌");
      expect(prompt).toContain("propose_action");
      expect(prompt).toContain("create_book");
      expect(prompt).not.toContain("sub_agent");
      expect(prompt).not.toContain("architect");
      expect(prompt).toContain("标题");
      expect(prompt).toContain("题材");
      expect(prompt).toContain("世界观");
      expect(prompt).toContain("主角");
      expect(prompt).toContain("核心冲突");
      expect(prompt).not.toContain("short_fiction_run");
      expect(prompt).not.toContain("generate_cover");
      expect(prompt).not.toContain("play_start");
      expect(prompt).not.toContain("play_step");
    });

    it("confirms creation then hands off to the six-step orchestration", () => {
      const prompt = buildAgentSystemPrompt(null, "zh", "book-create", {
        actionSource: "button",
        requestedIntent: "create_book",
      });
      expect(prompt).toContain("六步创作");
      expect(prompt).toContain("fast 保留完整六师编排，只跳过天衍仿真");
      expect(prompt).not.toContain("sub_agent");
      expect(prompt).toContain("不需要再调用");
      expect(prompt).toContain("创建长篇");
      expect(prompt).not.toContain("short_fiction_run");
      expect(prompt).not.toContain("play_start");
    });

    it("English book-create mode is isolated from short and play before confirmation", () => {
      const prompt = buildAgentSystemPrompt(null, "en", "book-create");
      expect(prompt).toContain("book creation assistant");
      expect(prompt).toContain("propose_action");
      expect(prompt).not.toContain("agent=\"architect\"");
      expect(prompt).not.toContain("short_fiction_run");
      expect(prompt).not.toContain("play_start");
    });
  });

  describe("short mode", () => {
    it("gates short-fiction and cover production behind a confirmation proposal", () => {
      const prompt = buildAgentSystemPrompt(null, "zh", "short");
      expect(prompt).toContain("Skoob Short 助手");
      expect(prompt).toContain("propose_action");
      expect(prompt).toContain("short_run");
      expect(prompt).toContain("generate_cover");
      expect(prompt).toContain("让用户确认");
      expect(prompt).not.toContain("short_fiction_run");
      expect(prompt).not.toContain("sub_agent");
      expect(prompt).not.toContain("architect");
      expect(prompt).not.toContain("play_step");
    });

    it("runs short_fiction_run only after short production is confirmed", () => {
      const prompt = buildAgentSystemPrompt(null, "zh", "short", {
        actionSource: "button",
        requestedIntent: "short_run",
      });
      expect(prompt).toContain("short_fiction_run");
      expect(prompt).not.toContain("generate_cover：");
      expect(prompt).not.toContain("sub_agent");
      expect(prompt).not.toContain("play_start");
    });

    it("runs generate_cover only after cover generation is confirmed", () => {
      const prompt = buildAgentSystemPrompt(null, "zh", "short", {
        actionSource: "button",
        requestedIntent: "generate_cover",
      });
      expect(prompt).toContain("generate_cover");
      expect(prompt).toContain("不要重跑正文");
      expect(prompt).not.toContain("short_fiction_run");
      expect(prompt).not.toContain("sub_agent");
      expect(prompt).not.toContain("play_start");
    });

    it("English short mode does not mention book-creation internals before confirmation", () => {
      const prompt = buildAgentSystemPrompt(null, "en", "short");
      expect(prompt).toContain("Skoob Short assistant");
      expect(prompt).toContain("propose_action");
      expect(prompt).not.toContain("short_fiction_run");
      expect(prompt).not.toContain("sub_agent");
      expect(prompt).not.toContain("architect");
    });

    it("fills shortRun.language from the user's requested output language instead of hardcoding the session language", () => {
      const zhPrompt = buildAgentSystemPrompt(null, "zh", "short");
      expect(zhPrompt).not.toContain("language=zh、chapters");
      expect(zhPrompt).toContain("language 填用户要求的产出语言");
      expect(zhPrompt).toContain("900-1200");
      expect(zhPrompt).toContain("600-800");

      const enPrompt = buildAgentSystemPrompt(null, "en", "short");
      expect(enPrompt).not.toContain("language=en, chapters");
      expect(enPrompt).toContain("the output language the user asked for");
      expect(enPrompt).toContain("900-1200");
      expect(enPrompt).toContain("600-800");
    });
  });

  describe("interactive film modes", () => {




    it("gates interactive-film creation behind a confirmation proposal", () => {
      const prompt = buildAgentSystemPrompt(null, "zh", "interactive-film");
      expect(prompt).toContain("互动影游创作助手");
      expect(prompt).toContain("propose_action");
      expect(prompt).toContain("interactive_film_create");
      expect(prompt).toContain("interactiveFilmCreate");
      expect(prompt).toContain("变量/旗标");
      expect(prompt).toContain("多结局");
      expect(prompt).toContain("不要在聊天里直接写完整交付稿");
      expect(prompt).not.toContain("script_create：");
      expect(prompt).not.toContain("storyboard_create：");
      expect(prompt).not.toContain("play_start：");
      expect(prompt).not.toContain("short_fiction_run");
      expect(prompt).not.toContain("sub_agent");
    });

    it("runs interactive_film_create only after interactive-film creation is confirmed", () => {
      const prompt = buildAgentSystemPrompt(null, "zh", "interactive-film", {
        actionSource: "button",
        requestedIntent: "interactive_film_create",
      });
      expect(prompt).toContain("interactive_film_create");
      expect(prompt).toContain("interactive-films/");
      expect(prompt).not.toContain("propose_action");
      expect(prompt).not.toContain("script_create：");
      expect(prompt).not.toContain("storyboard_create：");
      expect(prompt).not.toContain("play_start：");
      expect(prompt).not.toContain("short_fiction_run");
      expect(prompt).not.toContain("sub_agent");
    });
  });

  describe("play mode", () => {
    it("gates new world start behind a confirmation proposal before a world exists", () => {
      const prompt = buildAgentSystemPrompt(null, "zh", "play", { playWorldExists: false });
      expect(prompt).toContain("Skoob Play 助手");
      expect(prompt).toContain("propose_action");
      expect(prompt).toContain("play_start");
      expect(prompt).toContain("propose_action 就是确认卡");
      expect(prompt).toContain("playStart.worldContract");
      expect(prompt).toContain("playStart.visualContract");
      expect(prompt).toContain("playStart.initialScene 是确认后第一眼展示给玩家的正文场面");
      expect(prompt).toContain("设定摘要放 premise/worldContract");
      expect(prompt).toContain("动作跳板放 suggestedActions");
      expect(prompt).toContain("不要擅自加等级、数值、RPG 面板或固定每回合时间");
      expect(prompt).toContain("不要为了让确认卡更完整而补具体年限");
      expect(prompt).toContain("用户说“刚入门”就保持刚入门");
      expect(prompt).toContain("不要先用普通文字整理一遍再等用户二次确认");
      expect(prompt).not.toContain("play_step：");
      expect(prompt).not.toContain("short_fiction_run");
      expect(prompt).not.toContain("generate_cover");
      expect(prompt).not.toContain("sub_agent");
      expect(prompt).not.toContain("architect");
    });

    it("exposes play_step, play_revise, and play_edit after a world exists", () => {
      const prompt = buildAgentSystemPrompt(null, "zh", "play", { playWorldExists: true });
      expect(prompt).toContain("Skoob Play 助手");
      expect(prompt).toContain("play_step");
      expect(prompt).toContain("play_revise");
      expect(prompt).toContain("play_edit");
      expect(prompt).toContain("世界契约");
      expect(prompt).toContain("角色/物件/规则卡");
      expect(prompt).toContain("不推进时间");
      expect(prompt).toContain("用 play_edit");
      expect(prompt).toContain("用 play_revise");
      expect(prompt).toContain("重做/换版/改上一条");
      expect(prompt).not.toContain("propose_action");
      expect(prompt).not.toContain("play_start：");
      expect(prompt).not.toContain("short_fiction_run");
      expect(prompt).not.toContain("generate_cover");
      expect(prompt).not.toContain("sub_agent");
      expect(prompt).not.toContain("architect");
    });

    it("runs play_start only after world start is confirmed", () => {
      const prompt = buildAgentSystemPrompt(null, "zh", "play", {
        actionSource: "button",
        requestedIntent: "play_start",
      });
      expect(prompt).toContain("play_start");
      expect(prompt).toContain("worldContract");
      expect(prompt).toContain("没有明确规则就留空");
      expect(prompt).not.toContain("play_step");
      expect(prompt).not.toContain("propose_action");
      expect(prompt).not.toContain("short_fiction_run");
      expect(prompt).not.toContain("sub_agent");
    });
  });

  describe("book mode", () => {
    it("contains active-book writing tools and no cross-mode production tools", () => {
      const prompt = buildAgentSystemPrompt("my-book", "zh", "book");
      expect(prompt).toContain("my-book");
      // 写章节只有一个出口：创作流程。
      expect(prompt).toContain("novel_pipeline_advance");
      expect(prompt).toContain("novel_pipeline_regenerate");
      expect(prompt).not.toContain("sub_agent");
      expect(prompt).not.toContain("import_chapters");
      expect(prompt).toContain("generate_cover");
      expect(prompt).toContain("read");
      expect(prompt).toContain("write_truth_file");
      expect(prompt).toContain("rename_entity");
      expect(prompt).toContain("patch_chapter_text");
      expect(prompt).toContain("grep");
      expect(prompt).toContain("ls");
      expect(prompt).toContain("outline/story_frame.md");
      expect(prompt).toContain("roles/major/<name>.md");
      expect(prompt).not.toContain("short_fiction_run");
      expect(prompt).not.toContain("play_start");
      expect(prompt).not.toContain("play_step");
      expect(prompt).not.toMatch(/agent="architect"/);
    });

    it("steers chapter and step rewrites to the creation flow's regenerate", () => {
      const prompt = buildAgentSystemPrompt("my-book", "zh", "book");
      expect(prompt).toContain("改 / 修订 / 重写第 N 章");
      expect(prompt).toContain("novel_pipeline_regenerate(stepId, feedback=用户的修改意见)");
      expect(prompt).toContain("卷纲（卷与循环）");
      expect(prompt).toContain("不要自己去改设定文件来代替重做");
    });

    it("forbids answering chapter-writing requests with raw chapter prose in chat", () => {
      const prompt = buildAgentSystemPrompt("my-book", "zh", "book");
      expect(prompt).toContain("不要在聊天回答里直接写章节正文");
      expect(prompt).toContain("不能输出“# 第 N 章”");
      expect(prompt).toContain("“写下一章 / 继续写 / 再来一章” → novel_pipeline_advance");
      expect(prompt).toContain("说要调用工具就真的调用");
    });

    it("English active-book prompt is also isolated", () => {
      const prompt = buildAgentSystemPrompt("novel", "en", "book");
      expect(prompt).toContain("working on book \"novel\"");
      expect(prompt).toContain("novel_pipeline_advance");
      expect(prompt).not.toContain("sub_agent");
      expect(prompt).toContain("generate_cover");
      expect(prompt).not.toContain("short_fiction_run");
      expect(prompt).not.toContain("play_start");
      expect(prompt).not.toMatch(/agent="architect"/);
    });
  });

  describe("edit mode", () => {
    it("contains deterministic edit tools but no production tools", () => {
      const prompt = buildAgentSystemPrompt("my-book", "zh", "edit");
      expect(prompt).toContain("外部编辑助手");
      expect(prompt).toContain("read");
      expect(prompt).toContain("write_truth_file");
      expect(prompt).toContain("rename_entity");
      expect(prompt).toContain("patch_chapter_text");
      expect(prompt).toContain("grep");
      expect(prompt).toContain("ls");
      expect(prompt).not.toContain("sub_agent");
      expect(prompt).not.toContain("generate_cover");
      expect(prompt).not.toContain("short_fiction_run");
      expect(prompt).not.toContain("play_start");
    });
  });

  describe("global output rules", () => {
    it("forbids emoji in Chinese and English prompts", () => {
      expect(buildAgentSystemPrompt(null, "zh", "chat")).toContain("不要使用表情符号");
      expect(buildAgentSystemPrompt(null, "en", "chat")).toContain("Do not use emoji");
    });

    it("forbids claiming side effects without successful tool execution", () => {
      expect(buildAgentSystemPrompt(null, "zh", "chat")).toContain("不要虚报工具执行结果");
      expect(buildAgentSystemPrompt(null, "en", "chat")).toContain("do not claim side effects without successful tool results");
    });

    it("treats tool calls as the answer instead of encouraging filler before tools", () => {
      expect(buildAgentSystemPrompt(null, "zh", "play", { playWorldExists: false })).toContain("工具调用本身就是回答");
      expect(buildAgentSystemPrompt(null, "zh", "play", { playWorldExists: false })).toContain("不要先写寒暄");
      expect(buildAgentSystemPrompt(null, "en", "play", { playWorldExists: false })).toContain("the tool call itself is the answer");
      expect(buildAgentSystemPrompt(null, "en", "play", { playWorldExists: false })).toContain("do not add filler");
    });
  });
});
