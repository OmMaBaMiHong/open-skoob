/**
 * 小说知识库 × Agent 工具 —— 融合层的地基。
 *
 * 审计结论（platform-audit-2026-08-31.md 第四节）：拆完的书、知识库问答、
 * 专家团，聊天一个都调不到——「小说领域全能助手」是一组并列的页面，
 * 不是一个有能力面的 Agent。这里把三样注册成 pi-agent-core 工具，
 * 接进已有的 AgentSession 工具循环（Codex/Workbuddy 式：加能力 = 注册工具，
 * 不是在 server.ts 加意图分支）：
 *
 *   ask_knowledge_base     —— 图谱优先问答（kb-qa），聊天里直接问书
 *   get_character_dossier  —— 角色完整档案页（14 字段+轨迹+关系+循环+伏笔）
 *   deconstruct_book       —— 从聊天发起/查询拆书
 *   list_genre_books       —— 按流派查这个分类下的所有书与智能体（HAS_GENRE 聚合）
 *
 * 依赖全部注入：core 不碰 Neo4j/Postgres，server 接真实实现，测试塞假的。
 */
import { Type, type Static } from "@sinclair/typebox";
import type { AgentTool, AgentToolResult, AgentToolUpdateCallback } from "@earendil-works/pi-agent-core";
import type { QaAnswer } from "../tianwang/kb-qa.js";
import type { CharacterDossierView } from "../tianwang/kb-qa.js";

/** 流派集群查询结果。失败必须分型——「没这个流派」和「图谱挂了」是两种回答。 */
export type GenreBooksResult =
  | {
    readonly ok: true;
    /** 解析后的规范流派 id（Genre.name，英文 slug）。 */
    readonly genreId: string;
    /** 流派中文名。 */
    readonly genreName: string;
    readonly books: ReadonlyArray<{
      readonly id: string; readonly title: string; readonly agentCount: number;
    }>;
    /** 跨书精选智能体（按剧情权重排序）。 */
    readonly agents: ReadonlyArray<{
      readonly name: string; readonly graphId: string; readonly tier: string;
      readonly agentType: string; readonly bio: string; readonly plotWeight: number;
    }>;
  }
  | {
    readonly ok: false;
    readonly reason: "genre-not-found" | "graph-unavailable";
    /** genre-not-found 时给出可选项，让模型能自我纠正。 */
    readonly knownGenres?: ReadonlyArray<string>;
  };

function textResult<T = undefined>(text: string, details?: T): AgentToolResult<T> {
  return { content: [{ type: "text", text }], details: details as T };
}

/** server 注入的真实实现；测试注入假的。 */
export interface NovelKbToolDeps {
  /** 图谱优先问答（kb-qa 主入口，按书限定）。 */
  ask(input: { readonly slug: string; readonly question: string }): Promise<QaAnswer>;
  /** 角色档案页组装。解析不到该角色返回 null。 */
  characterDossier(input: { readonly slug: string; readonly name: string; readonly agentUid?: string }): Promise<CharacterDossierView | null>;
  /** 可问答的书（已拆到有图谱内容的）。 */
  listBooks(): Promise<ReadonlyArray<{ readonly slug: string; readonly title: string; readonly stage: string }>>;
  /** 拆书进度。 */
  deconstructionStatus(slug: string): Promise<{
    readonly stage: string; readonly done: number; readonly total: number;
    readonly failedReason?: string;
  } | null>;
  /**
   * 召唤专家（拆出的角色）。core 出提示词（buildExpertConsultPrompt），
   * server 只负责取档案 + 调模型——角色说什么话由档案与规则决定，不由接线层决定。
   */
  consultExpert(input: {
    readonly slug: string; readonly name: string;
    readonly question: string; readonly mode: ExpertConsultMode;
  }): Promise<{ readonly found: boolean; readonly name?: string; readonly reply?: string }>;
  /**
   * 当前会话所属书的流派（书配置里的自由文本；无书/未分类时 undefined）。
   * list_genre_books 的 genre 参数缺省时的回落——书会话里「这个流派」指它。
   */
  readonly currentGenre?: string;
  /** 全部流派的集群统计（名下书数/智能体数）。图谱不可用返回 null——不是「没有流派」。 */
  listGenreClusters(): Promise<ReadonlyArray<{
    readonly id: string; readonly zhName: string;
    readonly bookCount: number; readonly agentCount: number;
  }> | null>;
  /** 按流派查名下书目 + 跨书精选智能体（HAS_GENRE 边真实聚合）。 */
  listGenreBooks(genre: string): Promise<GenreBooksResult>;
}

const AskParams = Type.Object({
  slug: Type.String({ description: "书的 slug（图谱 id），用用户提到的书名对应的 slug。不知道 slug 时先用 deconstruct_book 列出书目。" }),
  question: Type.String({ description: "用户关于这本书的问题，原样传入，如「主角是谁，他经历了什么」「第5章讲了什么」「埋了哪些伏笔」。" }),
});

const DossierParams = Type.Object({
  slug: Type.String({ description: "书的 slug（图谱 id）。" }),
  name: Type.String({ description: "角色/势力名。别名也可（「太子」能落到本体）。" }),
  agentUid: Type.Optional(Type.String({ description: "已知人物 Agent UID 时传入，改名或同名时仍查询同一人物。" })),
});

const DeconstructParams = Type.Object({
  slug: Type.String({ description: "书的 slug。不确定就随便传，没有记录时会列出全部书目。" }),
  // 兼容老调用：只剩查进度一种动作；开始拆书统一用 tianwang_deconstruct_source。
  action: Type.Optional(Type.String({ description: "只支持 status（查进度）。" })),
});

export type ExpertConsultMode = "roleplay" | "advice";

/**
 * 专家召唤的人格提示词 —— 拆书档案变成"活人"的那一步。
 *
 * 两种模式，边界必须划死：
 *   roleplay  角色第一人称说话——只知道**自己经历过**的剧情（出场章以内），
 *             未出场的事、上帝视角的信息一律不知道。破功比答不上更糟。
 *   advice    以「这个角色的专家分身」身份给创作建议——可以谈角色的
 *             设计逻辑、行为动机、后续发展空间，视角是创作者的。
 *
 * 共同的硬规矩：**只依据档案与出场剧情**。档案没有的信息如实说不知道，
 * 不许用同名原著（如《红楼梦》原书）的常识补——那是另一本书。
 */
export function buildExpertConsultPrompt(
  view: CharacterDossierView,
  mode: ExpertConsultMode,
): string {
  const d = view.dossier;
  const profile = [
    `姓名：${d.name}${d.aliases.length > 0 ? `（别名：${d.aliases.join("、")}）` : ""}`,
    `身份定位：${d.type} · ${d.tier === "major" ? "主要角色" : "配角"}`,
    d.summary && `一句话：${d.summary}`,
    d.persona && `性格：${d.persona}`,
    d.appearance && `外貌：${d.appearance}`,
    d.bio && `背景：${d.bio}`,
    d.goal && `目标：${d.goal}`,
    d.conflict && `冲突：${d.conflict}`,
    d.abilities && `能力：${d.abilities}`,
    d.relationships && `关系：${d.relationships}`,
    d.growth && `成长弧线：${d.growth}`,
  ].filter(Boolean).join("\n");

  const journey = view.timeline
    .map((t) => `第${t.chapter}章${t.cycleTitle ? `【${t.cycleTitle}】` : ""}：${t.summary}`)
    .join("\n");

  const relations = view.relations
    .slice(0, 12)
    .map((r) => `${r.from} —[${r.type}]→ ${r.to}${r.description ? `（${r.description}）` : ""}`)
    .join("\n");

  const shared = [
    "## 档案",
    profile,
    "",
    "## 出场剧情（按章号）",
    journey || "（暂无出场记录）",
    relations ? `\n## 关系\n${relations}` : "",
    "",
    "## 硬规矩",
    "- 只依据上面的档案与出场剧情说话。档案没有的信息如实说「我不知道」/「档案里没有」。",
    "- 这是本书自己的设定，不是同名原著——不许用原著常识补全。",
  ].filter(Boolean).join("\n");

  if (mode === "roleplay") {
    return [
      `你现在**就是**${d.name}。用第一人称、贴合性格的语气说话。`,
      "",
      shared,
      "",
      "- 你只知道自己**经历过**的事（出场章以内的剧情）。没经历过的事、别人的秘密、后文的走向，你一概不知道。",
      "- 不要跳出角色解释「作为 AI」或谈论档案本身。",
    ].join("\n");
  }
  return [
    `你是《本书》中角色「${d.name}」的专家分身——以创作者视角深谙这个角色的一切设计。`,
    "",
    shared,
    "",
    "- 你在给**作者**提供创作咨询：这个角色为什么这样设计、某个情节下他会怎么反应、后续有哪些发展空间。",
    "- 建议要落在档案与已有剧情的延长线上，不要凭空另起人设。",
  ].join("\n");
}

export function createNovelKbTools(deps: NovelKbToolDeps): AgentTool[] {
  const askTool: AgentTool<typeof AskParams> = {
    name: "ask_knowledge_base",
    label: "问小说知识库",
    description:
      "Ask the novel knowledge base about a deconstructed book (graph-first Q&A, per-book scoped). " +
      "Use when the user asks anything about a book's plot, characters, structure, chapters or foreshadowing — " +
      "e.g. 主角是谁 / 他的发展过程 / 这书分几卷 / 第N章讲了什么 / 埋了哪些伏笔. " +
      "Answers carry chapter-anchored citations; never guess book content yourself when this tool can answer.",
    parameters: AskParams,
    async execute(
      _id: string, params: Static<typeof AskParams>,
      _signal?: AbortSignal, onUpdate?: AgentToolUpdateCallback,
    ): Promise<AgentToolResult<unknown>> {
      onUpdate?.(textResult(`查询知识库：${params.question}`));
      const answer = await deps.ask({ slug: params.slug, question: params.question });
      const cites = answer.citations
        .map((c) => `[${c.index}] ${c.kind}·${c.label}${c.chapterNumber ? `（第${c.chapterNumber}章）` : ""}`)
        .join("\n");
      return textResult(
        `${answer.answer}\n\n——引用——\n${cites || "（无）"}`,
        { kind: "kb_answer", slug: params.slug, facet: answer.facet, empty: answer.empty, citations: answer.citations },
      );
    },
  };

  const dossierTool: AgentTool<typeof DossierParams> = {
    name: "get_character_dossier",
    label: "取角色档案",
    description:
      "Get a character's complete dossier from a deconstructed book: 14-field profile, chapter-ordered appearance timeline, " +
      "relationship edges, cycles they participate in, and foreshadowing threads mentioning them. " +
      "Use for 角色档案 / 人物发展 / 关系网 requests where structured data beats prose.",
    parameters: DossierParams,
    async execute(
      _id: string, params: Static<typeof DossierParams>,
    ): Promise<AgentToolResult<unknown>> {
      const view = await deps.characterDossier({ slug: params.slug, name: params.name, ...(params.agentUid ? { agentUid: params.agentUid } : {}) });
      if (!view) {
        return textResult(
          `《${params.slug}》的图谱里没有找到「${params.name}」。可能名字不对，或这本书还没拆到设定师那一关。`,
          { kind: "character_dossier", found: false },
        );
      }
      const d = view.dossier;
      const lines = [
        `# ${d.name}（${d.type}·${d.tier}，剧情权重 ${d.plotWeight}）`,
        d.aliases.length > 0 ? `别名：${d.aliases.join("、")}` : "",
        d.firstChapter !== null ? `首次登场：第 ${d.firstChapter} 章 · 出场 ${d.appearanceCount} 章` : "",
        d.agentUid && `Agent UID：${d.agentUid}`,
        ...(d.media?.media.map(media => `${media.mediaType} #${media.id ?? "legacy"}${media.isPrimary ? "（主形象）" : ""}：${media.url ?? media.voiceRef ?? ""}${media.mediaType === "image" && !media.isOriginal ? "（旧头像／参考件）" : ""}`) ?? []),
        d.persona && `性格：${d.persona}`,
        d.goal && `目标：${d.goal}`,
        d.conflict && `冲突：${d.conflict}`,
        d.abilities && `能力：${d.abilities}`,
        d.growth && `成长弧线：${d.growth}`,
        view.cycles.length > 0 ? `参与循环：${view.cycles.join(" → ")}` : "",
        view.relations.length > 0
          ? `关系：${view.relations.slice(0, 12).map((r) => `${r.from}-[${r.type}]->${r.to}`).join("；")}`
          : "",
        view.foreshadows.length > 0
          ? `相关伏笔：${view.foreshadows.map((f) => `${f.title}（${f.status}）`).join("；")}`
          : "",
        "",
        "## 出场轨迹",
        ...view.timeline.map((t) => `第${t.chapter}章${t.cycleTitle ? `【${t.cycleTitle}】` : ""}：${t.summary}`),
      ].filter(Boolean);
      return textResult(lines.join("\n"), { kind: "character_dossier", found: true, view });
    },
  };

  const deconstructTool: AgentTool<typeof DeconstructParams> = {
    name: "deconstruct_book",
    label: "拆书",
    description:
      "Check deconstruction progress (七师流水线：拆成图谱+知识库+专家团). To START a deconstruction use tianwang_deconstruct_source. " +
      "Deconstruction runs in the background for hours on a full book; report the returned status honestly instead of assuming completion.",
    parameters: DeconstructParams,
    async execute(
      _id: string, params: Static<typeof DeconstructParams>,
    ): Promise<AgentToolResult<unknown>> {
      const status = await deps.deconstructionStatus(params.slug);
      if (!status) {
        const books = await deps.listBooks();
        return textResult(
          `没有《${params.slug}》的拆书记录（查询正常）。当前书目：${books.map((b) => `${b.slug}（${b.stage}）`).join("、") || "（空）"}`,
          { kind: "deconstruction_status", found: false },
        );
      }
      return textResult(
        `《${params.slug}》拆书阶段：${status.stage}（${status.done}/${status.total}）`
        + `${status.failedReason ? `\n失败原因：${status.failedReason}` : ""}`,
        { kind: "deconstruction_status", found: true, status },
      );
    },
  };

  const ConsultParams = Type.Object({
    slug: Type.String({ description: "书的 slug（图谱 id）。" }),
    name: Type.String({ description: "要召唤的角色/势力名，别名也可。" }),
    question: Type.String({ description: "要问这位专家的问题，或要他回应的情境。" }),
    mode: Type.Union([Type.Literal("roleplay"), Type.Literal("advice")], {
      description: "roleplay=角色第一人称扮演（只知道自己经历过的剧情）；advice=角色专家分身给创作建议。用户说「让他自己说」「扮演」用 roleplay，问设计/走向用 advice。",
    }),
  });

  const consultTool: AgentTool<typeof ConsultParams> = {
    name: "consult_expert",
    label: "召唤专家团",
    description:
      "Summon a deconstructed character as an expert: roleplay mode speaks in first person strictly within what the character " +
      "has experienced (their appeared chapters); advice mode consults the character's designer-persona for creative guidance. " +
      "Use when the user wants to talk TO a character, ask how a character would react, or get character-grounded writing advice. " +
      "Grounded in the graph dossier — the expert honestly says 不知道 for anything outside their record.",
    parameters: ConsultParams,
    async execute(
      _id: string, params: Static<typeof ConsultParams>,
      _signal?: AbortSignal, onUpdate?: AgentToolUpdateCallback,
    ): Promise<AgentToolResult<unknown>> {
      onUpdate?.(textResult(`召唤 ${params.name}（${params.mode === "roleplay" ? "本人到场" : "专家分身"}）…`));
      const out = await deps.consultExpert({
        slug: params.slug, name: params.name,
        question: params.question, mode: params.mode,
      });
      if (!out.found) {
        return textResult(
          `《${params.slug}》的专家团里没有「${params.name}」。可用 ask_knowledge_base 问「主要角色有哪些」先看名单。`,
          { kind: "expert_consult", found: false },
        );
      }
      return textResult(
        `【${out.name}${params.mode === "roleplay" ? "" : " · 专家分身"}】\n${out.reply ?? ""}`,
        { kind: "expert_consult", found: true, name: out.name, mode: params.mode },
      );
    },
  };

  const GenreBooksParams = Type.Object({
    genre: Type.Optional(Type.String({
      description: "流派名（中文如「退婚流」「废土生存」，或英文 id）。不传则用当前书所属的流派。",
    })),
  });

  const genreBooksTool: AgentTool<typeof GenreBooksParams> = {
    name: "list_genre_books",
    label: "查流派书目",
    description:
      "List all books under a genre (流派) with their expert-team agents, aggregated live from the knowledge graph " +
      "(HAS_GENRE edges). Use when the user asks 这个流派下有哪些书 / 同类作品怎么写的 / 参考本流派的既有书目. " +
      "Omit `genre` to use the current book's genre. The result distinguishes genre-not-found from " +
      "graph-unavailable — never tell the user a genre has no books when the graph is down.",
    parameters: GenreBooksParams,
    async execute(
      _id: string, params: Static<typeof GenreBooksParams>,
    ): Promise<AgentToolResult<unknown>> {
      const genre = params.genre?.trim() || deps.currentGenre?.trim() || "";
      if (!genre) {
        // 没有流派上下文时给全量清单，让模型能顺着挑一个。
        const clusters = await deps.listGenreClusters();
        if (clusters === null) {
          return textResult(
            "图谱暂不可用——这不是「没有流派」，请稍后再试。",
            { kind: "genre_books", ok: false, reason: "graph-unavailable" },
          );
        }
        return textResult(
          "当前会话没有流派上下文，也未指定流派。现有流派集群：\n"
          + (clusters.length > 0
            ? clusters.map((g) => `- ${g.zhName}（${g.id}）：${g.bookCount} 本书 · ${g.agentCount} 个智能体`).join("\n")
            : "（流派库为空）"),
          { kind: "genre_books", ok: false, reason: "genre-not-found" },
        );
      }
      const r = await deps.listGenreBooks(genre);
      if (!r.ok) {
        return textResult(
          r.reason === "graph-unavailable"
            ? "图谱暂不可用，查不了流派书目——稍后再试；不要据此断言这个流派的馆藏情况。"
            : `流派库里没有「${genre}」。可选：${(r.knownGenres ?? []).join("、") || "（空）"}`,
          { kind: "genre_books", ok: false, reason: r.reason },
        );
      }
      const lines = [
        `# 「${r.genreName}」流派集群（${r.genreId}）——${r.books.length} 本书`,
        "",
        ...(r.books.length > 0
          ? r.books.map((b) => `- 《${b.title}》（${b.id}）：专家团 ${b.agentCount} 位`)
          : ["（这个流派下还没有书。拆一本或按这个流派写一本，它的专家团就会挂进来。）"]),
        ...(r.agents.length > 0
          ? [
            "",
            `## 精选智能体（跨书，按剧情权重，共 ${r.agents.length} 位）`,
            ...r.agents.slice(0, 16).map((a) =>
              `- ${a.name}（${a.agentType || a.tier || "未分类"}·《${a.graphId}》）${a.bio ? `：${a.bio.slice(0, 60)}` : ""}`),
          ]
          : []),
        "",
        "追问某本书的内容用 ask_knowledge_base（slug 见上），召唤某个角色用 consult_expert。",
      ];
      return textResult(lines.join("\n"), { kind: "genre_books", ok: true, result: r });
    },
  };

  return [askTool, dossierTool, deconstructTool, consultTool, genreBooksTool];
}
