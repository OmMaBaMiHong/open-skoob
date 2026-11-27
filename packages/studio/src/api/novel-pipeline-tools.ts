import { Type } from "@earendil-works/pi-ai";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { GeneralAgentError } from "@skoob/core/db";

/**
 * 六步编排工具化:把 creationLoop 的六步流水线(意图卡→世界观→简介→大纲→
 * 卷与循环→正文)封装成 Agent 可调度的任务流工具。建书只走 propose_action(create_book)
 * 确认卡(尊重用户选的快速/仿真策略)；建好后用 status/advance/confirm/regenerate 推进。
 *
 * 与 Coding Agent 的"大 Plan 拆 123456 逐步执行"同构:六步 = Plan 步骤定义,
 * Agent 通过工具驱动 harness 按步骤执行(事件溯源/确认门/智能体累积全保留)。
 */

export interface NovelPipelineToolsDeps {
  readonly activeBookId?: string | null;
  readonly renameBook?: (bookId: string, title: string) => Promise<{ bookId: string; title: string }>;
  /** creationLoopRuntime.service——任务流推进/查询/确认。 */
  readonly service: {
    status(loopId: string): unknown;
    advance(loopId: string, options?: { autoReview?: boolean }): Promise<unknown>;
    review(loopId: string, stepId: string, review: { decision: "confirm" | "reject"; feedback?: string }): Promise<unknown>;
  };
  /** 书状态读取(book.json——creationLoop.status/error/loopId)。 */
  readonly readBookState: (bookId: string) => Promise<{ status?: string; error?: string; loopId?: string }>;
  /** 沿用已确认书配置恢复缺失的工作流；宿主负责所有权和初始化互斥。 */
  readonly recoverWorkflow?: (bookId: string, loopId: string) => Promise<unknown>;
  /** P3 天衍仿真推演(server 注入——图谱智能体 + 书内本体 → wonderwall → 推演摘要)。
   * LLM 在会话中随时可调(局部推演/剧情走向预演/势力行动预测)。 */
  readonly simulate?: (input: {
    bookId: string;
    direction: string;
    rounds?: number;
  }) => Promise<string>;
  /** P4 天魔灵感生成(server 注入——InspirationRewriter 定向改写 → 契合灵感的书名/简介)。 */
  readonly inspire?: (input: {
    instruction: string;
    genre: string;
    userPrompt?: string;
  }) => Promise<{ title: string; synopsis: string; premise: string }>;
  /** 图谱 RAG 问答(server 注入——query_book_graph 调 queryGraphRAG,对任意书提问)。 */
  readonly queryBookGraph?: (input: {
    bookId: string;
    query: string;
    domain?: string;
    topK?: number;
  }) => Promise<string>;
  /** 聊天内已上传的本地 TXT 原件(只落盘,不注入提示词;工具按文件名读取)。 */
  readonly uploadedSourceFiles?: ReadonlyArray<{
    readonly fileName: string;
    readonly storedPath: string;
    readonly size: number;
    readonly mimeType: string;
  }>;
  /** 天王拆母本(server 注入——优先使用聊天上传文件;无文件则按书名联网查找→下载入库→直接拆解,无预检)。 */
  readonly deconstructSource?: (input: {
    title: string;
    author?: string;
    license?: string;
    version?: string;
    fileName?: string;
    /** 已登记母本的 id：按 id 直接开拆（续拆、只拆前 N 章）。 */
    sourceId?: string;
    /** 只拆前 N 章（验证用）。 */
    chapterLimit?: number;
  }) => Promise<{ slug: string; sourceId: string; title: string; chapterCount: number }>;
  /** 天衍导演事件(server 注入——剧情事件注入下一步仿真)。 */
  readonly directorEvent?: (input: { bookId: string; eventText: string }) => Promise<{ ok: true }>;
  /** 重新生成任意已确认步骤(server 注入——rejectStep + 后台 resume/advance 重跑)。 */
  readonly regenerate: (input: { bookId: string; loopId: string; stepId: string; feedback?: string }) => Promise<{ ok: true }>;
  readonly readSkill?: (ref: { assetId: string; version: number }) => Promise<{ assetId: string; version: number; packageHash?: string; manifest: { name: string; body: string } }>;
  /** 派生子智能体(server 注入——选定实体按完整模板派生一批并落卡)。 */
  readonly derive: (input: { bookId: string; entityName: string; count?: number }) => Promise<{ added: number }>;
  /** 引用线上天王模板(server 注入——会员解锁后返回该模板图谱子集文本,Agent 用于创作)。 */
  readonly tianwangLibraryUse?: (input: { assetId: string }) => Promise<string>;
  /** 专家团成员完整档案(server 注入——单表查 agent 名册，召唤链路按 ID 取数)。 */
  readonly teamMember: (input: { agentId: string }) => Promise<Record<string, unknown> | null>;
}

/** 从 workflow snapshot 提取状态摘要(当前步骤/产出/意图卡候选),LLM 据此推进。 */
function summarizeSnapshot(snapshot: unknown, bookState: { status?: string; error?: string }): string {
  const snap = snapshot as {
    status?: string;
    currentStepId?: string | null;
    steps?: ReadonlyArray<{
      id: string;
      type?: string;
      status?: string;
      output?: Record<string, unknown>;
      error?: string;
      reviewFeedback?: string | null;
    }>;
  } | null;
  const lines: string[] = [];
  lines.push(`- 流水线状态: ${snap?.status ?? bookState.status ?? "未知"}`);
  if (snap?.currentStepId) lines.push(`- 当前步骤: ${snap.currentStepId}`);
  const current = snap?.steps?.find(step => step.id === snap.currentStepId)
    ?? snap?.steps?.find(step => step.status === "failed");
  const error = current?.error ?? (snap?.status === "failed" || !snap ? bookState.error : undefined);
  if (error) lines.push(`- 当前步骤错误: ${error}`);
  if (snap?.steps?.length) lines.push(`- 实际步骤 ID 与状态: ${snap.steps.map(step => `${step.id} (${step.status})`).join(" → ")}`);
  if (snap?.status === "failed") lines.push("- 恢复操作: novel_pipeline_advance，重试当前失败步骤并复用已保存产出。character 是大纲内部档案子阶段，不是独立步骤；内部档案失败不得据此重新生成世界观。");
  // 已打回、等待重做的步骤：把挂着的修改意见原样给出，并写明下一步怎么调——
  // 以前这里只写 rejected，智能体不知道挂着什么意见，犹豫着不动手。
  const rejected = snap?.steps?.find(step => step.status === "rejected");
  if (rejected) {
    const pending = (rejected as { reviewFeedback?: string | null }).reviewFeedback?.trim();
    lines.push(`- 步骤 ${rejected.id} 已打回、等待重做${pending ? `，挂着的修改意见：\n${pending.slice(0, 1500)}` : "（没有挂修改意见）"}`);
    lines.push(`- 下一步：直接调用 novel_pipeline_regenerate(stepId="${rejected.id}", feedback=用户最新的完整要求)。它会按意见重做这一步、作废后面的产出，并停在确认门。不要只回复文字，要真的调用。`);
  }
  // 意图卡产出(3 个候选书名)——用户三选一确认
  const intent = snap?.steps?.find((step) => step.id === "intent" && step.output);
  const candidates = intent?.output?.["intent"] as { titleCandidates?: string[] } | undefined;
  if (candidates?.titleCandidates?.length) {
    lines.push(`- 意图卡候选书名(A/B/C 三选一): ${candidates.titleCandidates.map((t, i) => `[${"ABC"[i] ?? i + 1}] ${t}`).join(" / ")}`);
  }
  // 已确认步骤产出摘要
  const confirmed = (snap?.steps ?? []).filter((step) => step.status === "confirmed" && step.output);
  if (confirmed.length > 0) {
    lines.push(`- 已确认产出: ${confirmed.map((step) => step.id).join(" → ")}`);
  }
  return lines.join("\n");
}

export function createNovelPipelineTools(deps: NovelPipelineToolsDeps): ReadonlyArray<AgentTool> {

  const statusParams = Type.Object({
    bookId: Type.String({ description: "书 id(deriveBookIdFromTitle 生成或 status 返回)。" }),
    loopId: Type.Optional(Type.String({ description: "loopId(可选——缺省按 bookId 读)。" })),
  });

  const advanceParams = Type.Object({
    bookId: Type.String({ description: "书 id。" }),
    loopId: Type.Optional(Type.String({ description: "loopId。" })),
    autoReview: Type.Optional(Type.Boolean({ description: "true=自动确认继续(auto 模式);false/缺省=停在确认门等用户。" })),
  });

  const reviewParams = Type.Object({
    bookId: Type.String({ description: "书 id。" }),
    loopId: Type.String({ description: "loopId。" }),
    stepId: Type.String({ description: "待确认步骤 id(如 intent/worldview/outline)。" }),
    feedback: Type.Optional(Type.String({ description: "确认时携带用户选中的书名(intent 三选一);驳回时携带修改意见。" })),
  });


  const textResult = (text: string): AgentToolResult<unknown> => ({
    content: [{ type: "text", text }],
    details: {},
  });

  const readState = async (bookId: string, loopId?: string) => {
    const bookState = await deps.readBookState(bookId);
    if (deps.activeBookId && loopId && loopId !== bookState.loopId) {
      throw new Error(`任务流必须属于当前书 ${deps.activeBookId}；请使用 novel_pipeline_status 返回的任务流 ID。`);
    }
    loopId ??= bookState.loopId;
    if (!loopId) return { bookState, loopId, snapshot: null, status: bookState.status };
    let snapshot: unknown = null;
    try {
      snapshot = await deps.service.status(loopId);
    } catch (err) {
      // 状态读取失败必须让 Agent 知道「查询失败」，而不是看成「无活动任务流」。
      const reason = err instanceof Error ? err.message : String(err);
      if (err instanceof Error && /Workflow.*not found/.test(reason)
        && loopId === bookState.loopId
        && (bookState.status === "starting" || bookState.status === "error"
          || bookState.status === "running" || bookState.status === "awaiting_review"
          || bookState.status === "paused" || bookState.status === "stopped")
        && deps.recoverWorkflow) {
        return { bookState, loopId, snapshot: null, status: bookState.status, needsRecovery: true };
      } else {
        throw new Error(`查询任务流 ${loopId} 状态失败: ${reason}`);
      }
    }
    return { bookState, loopId, snapshot, status: (snapshot as { status?: string } | null)?.status ?? bookState.status };
  };

  const tools: AgentTool[] = [
    ...(deps.activeBookId && deps.renameBook ? [{
      name: "rename_book",
      label: "Rename Book",
      description: "修改当前作品书名。只改显示名称，书 ID、母本、设定、章节和已确认任务保持不变；无活动任务流也可使用。不要为改书名调用 advance/regenerate，不要传母本 ID。",
      parameters: Type.Object({
        bookId: Type.Optional(Type.String({ description: "当前作品 ID，省略使用会话绑定的书。" })),
        title: Type.String({ minLength: 1, description: "用户明确指定的新书名；未指定则先询问。" }),
      }),
      async execute(_toolCallId: string, params: unknown): Promise<AgentToolResult<unknown>> {
        const input = params as { title: string };
        if (typeof input.title !== "string" || !input.title.trim() || input.title.includes("\0")) throw new Error("书名不能为空或包含空字符。");
        const result = await deps.renameBook!(deps.activeBookId!, input.title.trim());
        return { content: [{ type: "text", text: `书名已改为《${result.title}》，书 ID 保持 ${result.bookId}，已有内容与任务流不变。` }], details: result };
      },
    }] : []),
    {
      name: "novel_pipeline_status",
      description:
        "查询六步编排任务流状态:当前步骤/已确认产出/意图卡候选书名/错误。推进前先查状态决定下一步。",
      label: "Novel Pipeline Status",
      parameters: statusParams,
      async execute(_toolCallId: string, params: unknown): Promise<AgentToolResult<unknown>> {
        const input = params as { bookId: string; loopId?: string };
        const { bookState, loopId, snapshot, status, needsRecovery } = await readState(input.bookId, input.loopId);
        if (!loopId) {
          return textResult(`书 ${input.bookId} 无活动任务流(status=${status ?? "未知"})。${bookState.error ? `错误: ${bookState.error}` : ""}`);
        }
        if (needsRecovery) return textResult(`书 ${input.bookId} 已确认，初始化尚未完成，工作流暂未创建。${bookState.error ? `上次中断原因：${bookState.error}。` : ""}调用 novel_pipeline_advance 沿已确认的意图和母本恢复；若初始化仍在运行，系统会阻止重复启动。`);
        return textResult(`## 六步编排状态(${input.bookId})\n${summarizeSnapshot(snapshot, bookState)}`);
      },
    },
    {
      name: "novel_pipeline_advance",
      description:
        "推进六步编排任务流:执行当前步骤(LLM 生成——可能需要几分钟)。autoReview=true 时自动确认继续(auto 模式);" +
        "缺省停在确认门(awaiting_review)等用户确认(交互模式)。推进后返回新状态。",
      label: "Advance Novel Pipeline",
      parameters: advanceParams,
      async execute(_toolCallId: string, params: unknown): Promise<AgentToolResult<unknown>> {
        const input = params as { bookId: string; loopId?: string; autoReview?: boolean };
        const { loopId, needsRecovery } = await readState(input.bookId, input.loopId);
        if (!loopId) throw new Error(`书 ${input.bookId} 无活动任务流。`);
        const snapshot = needsRecovery
          ? await deps.recoverWorkflow!(input.bookId, loopId)
          : await deps.service.advance(loopId, { autoReview: input.autoReview === true });
        const bookState = await deps.readBookState(input.bookId);
        return textResult(`## 推进后状态\n${summarizeSnapshot(snapshot, bookState)}`);
      },
    },
    {
      name: "novel_pipeline_confirm",
      description:
        "确认当前待确认步骤(intent 确认时 feedback 携带用户三选一选中的书名——后续世界观/简介用确认书名)。确认后继续推进。",
      label: "Confirm Novel Pipeline Step",
      parameters: reviewParams,
      async execute(_toolCallId: string, params: unknown): Promise<AgentToolResult<unknown>> {
        const input = params as { bookId: string; loopId: string; stepId: string; feedback?: string };
        if (deps.activeBookId) await readState(input.bookId, input.loopId);
        const snapshot = await deps.service.review(input.loopId, input.stepId, {
          decision: "confirm",
          ...(input.feedback ? { feedback: input.feedback } : {}),
        });
        const bookState = await deps.readBookState(input.bookId);
        return textResult(`## 已确认 ${input.stepId}\n${summarizeSnapshot(snapshot, bookState)}`);
      },
    },
    ...(deps.simulate
      ? [{
          name: "novel_simulate",
          description:
            "P3 天衍仿真推演:用本书图谱智能体 + 书内源文件(世界观/大纲/卷纲)跑几轮舆情仿真,推演冲突/事件/势力动向。" +
            "LLM 在会话中随时可调——局部推演(当前剧情走向/反派下一步行动/势力博弈),不依赖流水线固定触发。",
          label: "Simulate",
          parameters: Type.Object({
            bookId: Type.String({ description: "书 id。" }),
            direction: Type.String({ description: "推演方向(如:反派下一步会怎么行动/当前冲突怎么演化)。" }),
            rounds: Type.Optional(Type.Number({ description: "推演轮数(可选——缺省 6 轮轻推演)。" })),
          }),
          async execute(_toolCallId: string, params: unknown): Promise<AgentToolResult<unknown>> {
            const input = params as { bookId: string; direction: string; rounds?: number };
            const summary = await deps.simulate!({ bookId: input.bookId, direction: input.direction, rounds: input.rounds });
            return textResult(`## 天衍仿真推演(${input.bookId})\n${summary || "(无推演产出——智能体为空或推演失败)"}`);
          },
        }]
      : []),
    ...(deps.inspire
      ? [{
          name: "tianmo_inspiration",
          description:
            "P4 天魔灵感生成:给一句话/方向 + 流派,生成契合流派的灵感(候选书名 + 简介 + 剧情种子)——" +
            "LLM 找灵感/定向改写时用(用户满意后用 propose_action(create_book) 出建书确认卡)。",
          label: "Tianmo Inspiration",
          parameters: Type.Object({
            instruction: Type.String({ description: "一句话/灵感方向。" }),
            genre: Type.String({ description: "流派(都市/玄幻/科幻…)。" }),
            userPrompt: Type.Optional(Type.String({ description: "用户附加约束(可选)。" })),
          }),
          async execute(_toolCallId: string, params: unknown): Promise<AgentToolResult<unknown>> {
            const input = params as { instruction: string; genre: string; userPrompt?: string };
            const result = await deps.inspire!({
              instruction: input.instruction,
              genre: input.genre,
              ...(input.userPrompt ? { userPrompt: input.userPrompt } : {}),
            });
            return textResult(
              [
                `## 天魔灵感(${input.genre})`,
                `- 候选书名: ${result.title || "(无)"}`,
                `- 简介: ${result.synopsis || "(无)"}`,
                `- 剧情种子: ${result.premise || "(无)"}`,
                `用户满意的话，用 propose_action(action=create_book, genre=${input.genre}, 灵感=上述内容) 出建书确认卡。`,
              ].join("\n"),
            );
          },
        }]
      : []),
    ...(deps.queryBookGraph
      ? [{
          name: "query_book_graph",
          description:
            "图谱 RAG 问答:对当前书(或指定书)的设定/智能体/章节/风格/大纲提问,统一走图谱向量+全文+RRF 融合+重排(queryGraphRAG)取命中片段回答。" +
            "用户问「这本书里 XX 是什么/某个人物/某个设定/某章内容/整体文风/大纲结构」时调用;query 用中文自然语言描述要查的内容。" +
            "回答必须引用返回的命中片段(标注章节号/实体),不要凭记忆编造;没有命中就如实说「这本书里没查到相关内容」，可以换个说法再查。",
          label: "Query Book Graph",
          parameters: Type.Object({
            bookId: Type.String({ description: "书 id(当前书)。用户挂了参考书/母本时,直接传书名也可以,系统会自动解析为已拆母本记录。" }),
            query: Type.String({ description: "要查的问题(如「主角的功法是什么」「第 3 章发生了什么」「整体文风如何」)。" }),
            domain: Type.Optional(Type.String({ description: "领域过滤(可选:设定/智能体/章节/风格/大纲)。" })),
            topK: Type.Optional(Type.Number({ description: "返回命中片段数(默认 6)。" })),
          }),
          async execute(_toolCallId: string, params: unknown): Promise<AgentToolResult<unknown>> {
            const input = params as { bookId: string; query: string; domain?: string; topK?: number };
            const text = await deps.queryBookGraph!({
              bookId: input.bookId,
              query: input.query,
              ...(input.domain ? { domain: input.domain } : {}),
              ...(input.topK ? { topK: input.topK } : {}),
            });
            return textResult(text);
          },
        }]
      : []),
    ...(deps.tianwangLibraryUse
      ? [{
          name: "tianwang_library_use",
          description:
            "引用线上流派模板或智能体资产用于创作:assetId 形如 genre:<id> / agent:<name>。" +
            "会员解锁后返回模板内容作为创作输入;非会员返回会员引导。" +
            "要查某本拆过的书(母本)的内容，用选中母本后的 query_novel_index / read_novel_asset，不走这里。",
          label: "Use Tianwang Template",
          parameters: Type.Object({
            assetId: Type.String({ description: "线上模板资产 id(genre:<id> / agent:<name>)。" }),
          }),
          async execute(_toolCallId: string, params: unknown): Promise<AgentToolResult<unknown>> {
            const input = params as { assetId: string };
            const text = await deps.tianwangLibraryUse!({ assetId: input.assetId });
            return textResult(text);
          },
        }]
      : []),
    ...(deps.deconstructSource
      ? [{
          name: "tianwang_deconstruct_source",
          description:
            "拆书（唯一入口）:把一本小说拆成可二创的母本(世界观→大纲→角色→卷纲→正文 + 母本 Skill)。" +
            "来源按顺序：用户在聊天里上传的 TXT(传 fileName)→ 已登记过的同名母本 → 公共领域书库(Project Gutenberg，只有英文公版书)。" +
            "中文网文公共书库里没有，要请用户先上传 TXT 原件。书名缺失时先向用户要书名。拆书进度用 deconstruct_book 查。" +
            (deps.uploadedSourceFiles?.length
              ? ` 当前聊天已上传的本地原件:${deps.uploadedSourceFiles.map((f) => `${f.fileName}(${f.size} bytes)`).join("、")}。`
              : ""),
          label: "Deconstruct Source Book",
          parameters: Type.Object({
            title: Type.String({ description: "母本书名(缺失先问用户)。" }),
            author: Type.Optional(Type.String({ description: "作者名(可选)。" })),
            fileName: Type.Optional(Type.String({ description: "用户在聊天里上传的 TXT 文件名(上传了就必须传)。" })),
            sourceId: Type.Optional(Type.String({ description: "已登记母本的 id(deconstruct_book 查进度时能看到)。传了就按 id 直接开拆。" })),
            chapterLimit: Type.Optional(Type.Integer({ minimum: 1, description: "只拆前 N 章(验证用)。不传拆全本。" })),
            license: Type.Optional(Type.String({ description: "来源声明: owned | licensed | public-domain（可选，缺省 licensed）。" })),
            version: Type.Optional(Type.String({ description: "版本号(可选,缺省 1.0.0)。" })),
          }),
          async execute(_toolCallId: string, params: unknown): Promise<AgentToolResult<unknown>> {
            const input = params as { title: string; author?: string; license?: string; version?: string; fileName?: string; sourceId?: string; chapterLimit?: number };
            const result = await deps.deconstructSource!({
              title: input.title,
              ...(input.author ? { author: input.author } : {}),
              ...(input.license ? { license: input.license } : {}),
              ...(input.version ? { version: input.version } : {}),
              ...(input.fileName ? { fileName: input.fileName } : {}),
              ...(input.sourceId ? { sourceId: input.sourceId } : {}),
              ...(input.chapterLimit ? { chapterLimit: input.chapterLimit } : {}),
            });
            return textResult(`拆书已启动：《${result.title}》(sourceId=${result.sourceId}) 共 ${result.chapterCount} 章已入库，由七师流水线在后台拆解。进度用 deconstruct_book(action=status, slug=${result.slug}) 查；完成后可在天王模板/天王技能查看。`);
          },
        }]
      : []),
    ...(deps.directorEvent
      ? [{
          name: "tianyan_director_event",
          description:
            "天衍导演事件:提交一条剧情事件(如:反派提前发现主角、某角色意外死亡)注入下一步仿真推演。" +
            "事件描述缺失时先向用户要具体内容(人物/冲突/后果),再提交。",
          label: "Director Event",
          parameters: Type.Object({
            bookId: Type.String({ description: "书 id(当前书)。" }),
            eventText: Type.String({ description: "剧情事件描述(人物/冲突/后果——缺失先问用户)。" }),
          }),
          async execute(_toolCallId: string, params: unknown): Promise<AgentToolResult<unknown>> {
            const input = params as { bookId: string; eventText: string };
            await deps.directorEvent!({ bookId: input.bookId, eventText: input.eventText });
            return textResult(`导演事件已注入 ${input.bookId} 的下一步仿真推演。`);
          },
        }]
      : []),
    {
      name: "novel_pipeline_regenerate",
      description:
        "重新生成指定创作步骤(意图卡/世界观/书名简介/大纲/卷与循环/正文)。" +
        "用户要求重新生成整步内容时用——重跑该步骤,重跑后停在确认门等用户确认。仅改作品书名使用 rename_book，不重生成、不作废步骤。" +
        "意图卡/世界观/书名简介/大纲重做后，它后面已生成的步骤全部作废，确认后按流程重新往下走；正文重写不影响后面的章。" +
        "stepId 必须取自 novel_pipeline_status 返回的实际步骤 ID，例如 outline、chapter_plan-1、chapter_write-1。内部档案失败使用 novel_pipeline_advance 续跑，不要重做世界观。" +
        "根据本次修改需要，用 skillRefs 指定要交给实际写手的方法包资产和版本；优先用户选定的方法。未指定时不附加技能包。",
      label: "Regenerate Novel Pipeline Step",
      parameters: Type.Object({
        bookId: Type.String({ description: "书 id。" }),
        loopId: Type.Optional(Type.String({ description: "loopId(可选——缺省按 bookId 读)。" })),
        stepId: Type.String({ description: "要重新生成的实际步骤 ID，必须先查询 novel_pipeline_status；例如 outline 或 chapter_plan-1。" }),
        feedback: Type.Optional(Type.String({ description: "重新生成的原因/修改意见(可选——据此重跑该步)。" })),
        skillRefs: Type.Optional(Type.Array(Type.Object({ assetId: Type.String({ pattern: "^[1-9][0-9]{0,18}$" }), version: Type.Integer({ minimum: 1 }) }), { maxItems: 64 })),
      }),
      async execute(_toolCallId: string, params: unknown): Promise<AgentToolResult<unknown>> {
        const input = params as { bookId: string; loopId?: string; stepId: string; feedback?: string; skillRefs?: { assetId: string; version: number }[] };
        const { loopId, snapshot } = await readState(input.bookId, input.loopId);
        if (!loopId) throw new Error(`书 ${input.bookId} 无活动任务流。`);
        const steps = (snapshot as { steps?: ReadonlyArray<{ id: string }> } | null)?.steps ?? [];
        if (!steps.some(step => step.id === input.stepId)) throw new Error(`步骤 ${input.stepId} 不存在。实际步骤: ${steps.map(step => step.id).join("、")}。当前步骤内部档案失败请用 novel_pipeline_advance 续跑，不要重做世界观。`);
        const methods: string[] = [];
        const notices: string[] = [];
        if (deps.readSkill) for (const ref of new Map((input.skillRefs ?? []).map(ref => [ref.assetId, ref])).values()) {
          try {
            const skill = await deps.readSkill(ref);
            methods.push(`方法包 ${skill.manifest.name}（assetId=${skill.assetId}, version=${skill.version}）：\n${skill.manifest.body}`);
          } catch (error) {
            if (!(error instanceof GeneralAgentError && ["SKILL_NOT_FOUND", "SKILL_DISABLED", "SKILL_VERSION_NOT_FOUND", "SKILL_RESOURCE_NOT_FOUND", "SKILL_INTEGRITY"].includes(error.code))) throw error;
            notices.push(`技能 #${ref.assetId} 暂不可用，已跳过。`);
          }
        }
        const feedback = methods.length ? [input.feedback, `本次修改按需指定的方法规则，优先于内置同类风格建议；保留既有输出结构和确认状态。\n${methods.join("\n\n")}`].filter(Boolean).join("\n\n") : input.feedback;
        await deps.regenerate({ bookId: input.bookId, loopId, stepId: input.stepId, feedback });
        return textResult(`${notices.length ? notices.join("\n") + "\n\n" : ""}## 已触发重新生成 ${input.stepId}\n(重跑后停在确认门等用户确认；设定类步骤重做后，后面的步骤已作废，确认后按流程重新生成)`);
      },
    },
    {
      name: "novel_pipeline_derive",
      description:
        "为指定智能体/势力/物品派生子智能体(成员/从业者/型号/阶段等)——按完整模板生成完整档案并落卡。" +
        "用户想扩充某势力/组织的成员、或正文出现大纲未覆盖的新角色时用。",
      label: "Derive Novel Agents",
      parameters: Type.Object({
        bookId: Type.String({ description: "书 id。" }),
        entityName: Type.String({ description: "要派生的实体名(如「异调局」「镇魂将」)。" }),
        count: Type.Optional(Type.Number({ description: "派生数量(默认 8)。" })),
      }),
      async execute(_toolCallId: string, params: unknown): Promise<AgentToolResult<unknown>> {
        const input = params as { bookId: string; entityName: string; count?: number };
        const result = await deps.derive({ bookId: input.bookId, entityName: input.entityName, count: input.count });
        return textResult(`已为「${input.entityName}」派生 ${result.added} 个子智能体(完整档案,已落卡)。`);
      },
    },
    {
      name: "get_team_member",
      description:
        "获取专家团成员的完整档案（人设/目标/冲突/能力/关系/成长线/行为口径）。" +
        "召唤作品专家团后，需要某位成员深入参与剧情、或要引用它的档案事实时，按名册给出的成员 ID 调用。",
      label: "Get Team Member Profile",
      parameters: Type.Object({
        agentId: Type.String({ description: "成员 ID（名册中给出的 ID，原样传入）。" }),
      }),
      async execute(_toolCallId: string, params: unknown): Promise<AgentToolResult<unknown>> {
        const input = params as { agentId: string };
        const member = await deps.teamMember({ agentId: input.agentId.trim() });
        if (!member) return textResult(`没有找到成员 ${input.agentId}，请核对名册中的 ID。`);
        const line = (label: string, value: unknown): string => {
          const text = typeof value === "string" && value.trim() ? value.trim() : "（未填）";
          return `- ${label}：${text}`;
        };
        return textResult([
          `## ${String(member.name ?? input.agentId)}`,
          line("分类", member.agentType) + (member.tier ? `（${member.tier}）` : ""),
          line("剧情权重", member.plotWeight),
          line("人设", member.persona),
          line("简介", member.bio),
          line("目标", member.goal),
          line("冲突", member.conflict),
          line("能力", member.abilities),
          line("关系", member.relationships),
          line("成长线", member.growth),
          line("行为口径", member.behavior),
          `流派标签：${Array.isArray(member.flowTags) && member.flowTags.length > 0 ? member.flowTags.join("、") : "（无）"}`,
          // 历次推演沉淀的来历与手段（名册里承诺了「完整档案含记忆」）。
          ...(typeof member.memory === "string" && member.memory.trim() ? ["", member.memory.trim()] : []),
        ].join("\n"));
      },
    },
  ];
  return tools.map(tool => {
    if (!deps.activeBookId || !(tool.name.startsWith("novel_pipeline_")
      || ["rename_book", "novel_simulate", "tianyan_director_event"].includes(tool.name))) return tool;
    return { ...tool, execute: async (...args: Parameters<AgentTool["execute"]>) => {
      const input = args[1] as { bookId?: string };
      if (input.bookId && input.bookId !== deps.activeBookId) {
        throw new Error(`只能操作当前书 ${deps.activeBookId}，不能操作 ${input.bookId}（母本仅供参考）。`);
      }
      args[1] = { ...input, bookId: deps.activeBookId };
      return tool.execute(...args);
    } };
  });
}
