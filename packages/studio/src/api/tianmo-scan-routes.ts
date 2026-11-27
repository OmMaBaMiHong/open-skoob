import { parseModelJson } from "@skoob/core";
/**
 * 天魔扫榜路由（2026-09-10 计划 G2）—— 网文榜单的市场分析。
 *
 * 方法论对齐 Openwrite / 上游 story-long-scan & story-short-scan：
 *   统一扫榜模板 = 取样（库内快照直出）→ 质量检查（<15 条标数据稀疏）→
 *   编码分析 → 频次统计 → 报告（Phase 3 模板）→ 选题决策（Phase 4 四步）。
 * 策略 = 长篇/短篇两套维度包（SCAN_STRATEGIES），平台口径差异写进提示词数据，不做代码分支。
 *
 * 权限：扫榜报告登录可用；按用户自己的模型与 Key 计费。
 * 平台/榜单清单公开（对齐热榜信息矩阵）。
 */
import { readScanCache, scanCacheKey, writeScanCache } from "./tianmo-scan-cache.js";
import type { Hono } from "hono";
import { latestHotboardSnapshots } from "@skoob/core/db";
import {
  saveScanReport, listScanReports, getScanReport,
} from "@skoob/core/db";
import { getHotboardSource } from "@skoob/tianmo";
import { identityOf, requireFeature } from "./auth-context.js";

/** 扫榜平台组：mode 决定用哪套维度策略。 */
interface ScanGroup {
  readonly id: string;
  readonly name: string;
  readonly mode: "long" | "short";
  /** 平台调性/核心指标（Openwrite 平台特性速查，进提示词）。 */
  readonly profile: string;
  readonly boardIds: ReadonlyArray<string>;
}

const SCAN_GROUPS: ReadonlyArray<ScanGroup> = [
  { id: "fanqie", name: "番茄小说", mode: "long", profile: "下沉市场免费阅读；核心指标=在读数；读者要脑洞、快节奏、强爽感", boardIds: ["fanqie-fiction", "fanqie-fiction-black"] },
  { id: "qidian", name: "起点中文网", mode: "long", profile: "男频硬核付费；核心指标=月票/畅销（真金白银投票）；玄幻/都市/科幻/游戏", boardIds: ["qidian-fiction-yuepiao", "qidian-fiction-hotsales", "qidian-fiction-sign", "qidian-fiction-newbook"] },
  { id: "qimao", name: "七猫小说", mode: "long", profile: "下沉市场免费阅读；核心指标=热度；快节奏爽文，男女频分开看", boardIds: ["qimao-fiction-boy", "qimao-fiction-girl"] },
  { id: "jjwxc", name: "晋江文学城", mode: "long", profile: "女频精品付费；核心指标=收藏/营养液/积分；言情/纯爱/衍生", boardIds: ["jjwxc-fiction"] },
  { id: "dianzhong", name: "点众短篇", mode: "short", profile: "精品快节奏短篇；核心指标=完读率(评分参考)；家庭复仇/假千金/弹幕流，1-2万字", boardIds: ["dianzhong-short"] },
];

/** 有效样本下限：低于它的方向不许给「高」可行性（上游硬规则）。 */
const SPARSE_THRESHOLD = 15;

/** 长篇维度包（story-long-scan Phase 2/3）。 */
const LONG_DIMENSIONS = `
1. 题材分布：榜上哪些题材最多（频次统计，给出数量）
2. 新题材信号：新出现或正在上升的题材组合（附代表书目）
3. 经典题材动态：老牌题材的走势（上升/稳定/下降）
4. 新元素提取：新人物设定 / 新开篇切入点 / 新桥段套路（各附代表作）
5. 关键数据洞察：字数与更新特征、书名命名规律、简介开头反复出现的关键词
6. 值得关注的方向：3 个方向，各附为什么值得关注 + 可行性评估`;

/** 短篇维度包（story-short-scan Phase 2/3）：短篇是情绪市场，风口寿命短。 */
const SHORT_DIMENSIONS = `
1. 情绪热度排行：虐恋/反转/悬疑/治愈/打脸等情绪类型频次（表：类型/数量/趋势/代表作）
2. 题材热点：反复出现的设定/场景（热度/竞争程度/门槛）
3. 关键数据洞察：篇幅区间、开头模式（前3句怎么钩人）、结尾类型(HE/BE/开放式)比例、标题命名规律、人设热词
4. 风口预警：🔥正在爆发 / ⚡即将起风 / ⚠️即将饱和（各附依据）
5. 值得写的方向：3 个方向，各附情绪拉扯方式 + 可行性`;

/** 统一扫榜模板（系统提示词）：核心哲学 + 硬规则 + 输出 JSON 契约。 */
function scanSystemPrompt(mode: "long" | "short"): string {
  return [
    "你是网络小说市场分析师，基于榜单样本做扫榜分析。核心哲学：",
    "1. 扫榜看模式，别只看排名——单本上榜只是个例，同方向多本重复才算信号；每条结论都必须引用榜上样本。",
    "2. 流量型平台和付费型平台成功标准不同，不要把不同口径合并成一个热度分数。",
    "3. 扫榜的目的是找到作者能写的方向，不按热度直接给结论；每个选题都要做可行性判断。",
    "",
    "硬规则：",
    "- 标注了[数据稀疏]（有效样本<15）的榜单，相关方向可行性不许给「高」，强制降「中」并说明样本不足。",
    "- 「能爆的原因」只记为假设（写明：假设，待拆文验证）。",
    "- 不输出无法从样本支撑的题材；必须给失败风险和开写前的低成本验证动作。",
    "",
    mode === "long"
      ? `本次是【长篇】扫榜，分析维度：\n${LONG_DIMENSIONS}`
      : `本次是【短篇】扫榜，分析维度：\n${SHORT_DIMENSIONS}`,
    "",
    "只返回严格 JSON（无 markdown、无代码块），结构：",
    `{
  "overview": "一句话核心发现",
  "sections": [
    { "title": "板块标题", "type": "table", "headers": ["列名..."], "rows": [["单元格..."]] },
    { "title": "板块标题", "type": "list", "items": ["条目（可带🔥⚡⚠️emoji）"] }
  ],
  "topics": [
    {
      "title": "选题一句话方向", "genre": "题材组合", "audience": "目标读者",
      "whyHot": "能爆的原因（假设，待拆文验证）",
      "market": "市场验证：同方向几本+趋势+反例",
      "differentiation": "差异化定位",
      "feasibility": "高|中|低", "feasibilityReason": "理由（写明同方向几本+趋势）",
      "risk": "最可能的失败点", "validation": "开写前怎么低成本验证",
      "lengthPlatform": "建议篇幅与目标平台"
    }
  ],
  "oneLiner": "一句话犀利总结"
}`,
    "sections 用 4-6 个板块覆盖上述分析维度；topics 给 2-3 个，按可行性从高到低排序。",
  ].join("\n");
}

/** 样本清单 → 分析输入（含每板条数与质量标注）。 */
interface ScanSample {
  readonly boardId: string;
  readonly boardName: string;
  readonly rank: number;
  readonly title: string;
  readonly meta?: Record<string, unknown>;
}

function buildSamplesInput(boardIds: ReadonlyArray<string>, snapshots: Awaited<ReturnType<typeof latestHotboardSnapshots>>): {
  text: string;
  sampleCount: number;
  qualityNotes: ReadonlyArray<string>;
} {
  const samples: ScanSample[] = [];
  const qualityNotes: string[] = [];
  const wanted = new Set(boardIds);
  for (const snapshot of snapshots) {
    if (!wanted.has(snapshot.boardId)) continue;
    const items = snapshot.items.slice(0, 30);
    if (snapshot.items.length < SPARSE_THRESHOLD) {
      qualityNotes.push(`${snapshot.boardId}:数据稀疏(${snapshot.items.length}条<${SPARSE_THRESHOLD})`);
    }
    items.forEach((item, index) => {
      const record = item as { title?: string; meta?: Record<string, unknown> };
      samples.push({
        boardId: snapshot.boardId,
        boardName: getHotboardSource(snapshot.boardId)?.name ?? snapshot.boardId,
        rank: index + 1,
        title: String(record.title ?? ""),
        ...(record.meta ? { meta: record.meta } : {}),
      });
    });
  }
  const text = JSON.stringify(samples.map((sample) => ({
    板: sample.boardName, 排名: sample.rank, 书名: sample.title, 指标: sample.meta,
  })), null, 0);
  return { text, sampleCount: samples.length, qualityNotes };
}

export interface TianmoScanDeps {
  /** LLM：与线上创作同一套模型配置（server 组装，同脑洞批任务）。 */
  readonly buildLLM: () => Promise<{ readonly model?: string; complete: (system: string, user: string) => Promise<string> }>;
  /**
   * 作品对标（原「市场雷达」）：拿自己的一本书对照最新一次扫榜采集的趋势快照，
   * 给出匹配度、同类拥挤度、差异化、风险与建议。和扫榜同一份数据，归在扫榜这里。
   */
  readonly bookFit?: {
    readonly ownsBook: (bookId: string, userId: string) => Promise<boolean>;
    readonly run: (bookId: string) => Promise<unknown>;
    readonly history: (bookId: string) => Promise<unknown>;
  };
}

export function registerTianmoScanRoutes(app: Hono, deps: TianmoScanDeps): void {
  if (deps.bookFit) {
    const bookFit = deps.bookFit;
    app.post("/api/v1/tianmo/scan/book-fit", async (c) => {
      const identity = await identityOf(c);
      if (!identity.userId) return c.json({ error: { code: "LOGIN_REQUIRED", message: "请先登录后使用。" } }, 401);
      const body = await c.req.json().catch(() => ({}) as Record<string, unknown>);
      const bookId = typeof body.bookId === "string" ? body.bookId.trim() : "";
      if (!bookId) return c.json({ error: { code: "INVALID_INPUT", message: "请指定要对标的书。" } }, 400);
      if (!await bookFit.ownsBook(bookId, identity.userId)) {
        return c.json({ error: { code: "NOT_YOUR_BOOK", message: "这不是你的书。" } }, 403);
      }
      try {
        return c.json(await bookFit.run(bookId) as Record<string, unknown>);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return c.json({ error: { code: "BOOK_FIT_FAILED", message } }, 500);
      }
    });
    app.get("/api/v1/tianmo/scan/book-fit/:bookId/history", async (c) => {
      const identity = await identityOf(c);
      if (!identity.userId) return c.json({ error: { code: "LOGIN_REQUIRED", message: "请先登录后使用。" } }, 401);
      const bookId = c.req.param("bookId");
      if (!await bookFit.ownsBook(bookId, identity.userId)) {
        return c.json({ error: { code: "NOT_YOUR_BOOK", message: "这不是你的书。" } }, 403);
      }
      return c.json({ items: await bookFit.history(bookId) });
    });
  }

  // 平台/榜单清单（公开，对齐「采集信息所有人可见」矩阵）；带各板样本数与新鲜度。
  app.get("/api/v1/tianmo/scan/platforms", async (c) => {
    const snapshots = await latestHotboardSnapshots({ summary: true, boardIds: SCAN_GROUPS.flatMap(group => group.boardIds) });
    const latest = new Map(snapshots.map((snapshot) => [snapshot.boardId, snapshot]));
    const platforms = SCAN_GROUPS.map((group) => ({
      id: group.id,
      name: group.name,
      mode: group.mode,
      profile: group.profile,
      boards: group.boardIds.map((boardId) => {
        const snapshot = latest.get(boardId);
        const count = snapshot?.sampleCount ?? 0;
        return {
          id: boardId,
          name: getHotboardSource(boardId)?.name ?? boardId,
          ...(snapshot ? { updatedAt: Date.parse(snapshot.capturedAt as string) } : {}),
          sampleCount: count,
          sparse: count > 0 && count < SPARSE_THRESHOLD,
        };
      }),
    }));
    return c.json({ platforms });
  });

  // 生成扫榜报告：统一功能映射，默认登录按量可用。
  app.post("/api/v1/tianmo/scan/reports", async (c) => {
    const access = await requireFeature(c, "scan.report");
    if (access) return access;
    const identity = await identityOf(c);
    if (!identity.userId) return c.json({ error: { code: "LOGIN_REQUIRED", message: "请先登录后使用。" } }, 401);

    const body = await c.req.json().catch(() => ({}) as Record<string, unknown>);
    const groupId = String(body.platform ?? "").trim();
    const group = SCAN_GROUPS.find((entry) => entry.id === groupId);
    if (!group) {
      return c.json({ error: { code: "INVALID_INPUT", message: `未知扫榜平台: ${groupId || "(空)"}` } }, 400);
    }
    const requestedIds = Array.isArray(body.boardIds)
      ? body.boardIds.filter((id: unknown): id is string => typeof id === "string" && group.boardIds.includes(id))
      : [];
    const boardIds = requestedIds.length > 0 ? requestedIds : [...group.boardIds];

    const snapshots = await latestHotboardSnapshots();
    const { text, sampleCount, qualityNotes } = buildSamplesInput(boardIds, snapshots);
    if (sampleCount === 0) {
      return c.json({ error: { code: "NO_SAMPLES", message: "该平台暂无榜单样本，请等采集循环跑完后再试。" } }, 409);
    }

    try {
      const llm = await deps.buildLLM();
      // 同一批样本 + 同一模型直接复用报告：为该用户落一份，不再调用模型（不扣 Token）。
      const cacheKey = llm.model
        ? scanCacheKey({ mode: group.mode, platform: group.id, boardIds, samples: text, qualityNotes, model: llm.model })
        : null;
      const hit = cacheKey ? await readScanCache(cacheKey).catch(() => null) : null;
      if (hit) {
        const cachedId = await saveScanReport({
          userId: identity.userId, mode: group.mode, platform: group.id, boardIds, sampleCount,
          ...(qualityNotes.length > 0 ? { qualityNote: qualityNotes.join("；") } : {}),
          report: hit.report, topics: [...hit.topics],
        });
        return c.json({ ...await getScanReport(identity.userId, cachedId), cached: true });
      }
      const qualityLine = qualityNotes.length > 0 ? `\n\n质量标注：${qualityNotes.join("；")}` : "";
      const content = await llm.complete(
        scanSystemPrompt(group.mode),
        `扫榜对象：${group.name}（${group.profile}）\n榜单：${boardIds.join("、")}\n` +
        `样本（共 ${sampleCount} 条，取各榜前 30）：\n${text}${qualityLine}`,
      );
      if (!content.includes("{")) throw new Error(`模型未返回 JSON: ${content.slice(0, 200)}`);
      const parsed = parseModelJson(content) as {
        overview?: string;
        sections?: ReadonlyArray<Record<string, unknown>>;
        topics?: ReadonlyArray<Record<string, unknown>>;
        oneLiner?: string;
      };
      const report = {
        overview: parsed.overview ?? "",
        sections: parsed.sections ?? [],
        oneLiner: parsed.oneLiner ?? "",
      };
      const topics = parsed.topics ?? [];
      if (cacheKey) {
        await writeScanCache(cacheKey, report, topics).catch((error: unknown) => {
          console.warn("[tianmo/scan] 报告缓存写入失败（报告照常返回）:", error instanceof Error ? error.message : error);
        });
      }
      const reportId = await saveScanReport({
        userId: identity.userId,
        mode: group.mode,
        platform: group.id,
        boardIds,
        sampleCount,
        ...(qualityNotes.length > 0 ? { qualityNote: qualityNotes.join("；") } : {}),
        report,
        topics,
      });
      return c.json(await getScanReport(identity.userId, reportId));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("[tianmo/scan] 报告生成失败:", message);
      await saveScanReport({
        userId: identity.userId, mode: group.mode, platform: group.id, boardIds,
        sampleCount, status: "failed", error: message, report: {}, topics: [],
      }).catch(() => undefined);
      return c.json({ error: { code: "SCAN_FAILED", message: `扫榜分析失败：${message}` } }, 502);
    }
  });

  // 本人历史报告（列表 + 详情），按用户隔离。
  app.get("/api/v1/tianmo/scan/reports", async (c) => {
    const identity = await identityOf(c);
    if (!identity.userId) return c.json({ reports: [] });
    const limit = Math.max(1, Math.min(Number.parseInt(c.req.query("limit") ?? "30", 10) || 30, 100));
    const reports = await listScanReports(identity.userId, limit, {
      platform: c.req.query("platform"),
      mode: c.req.query("mode"),
      status: c.req.query("status"),
      summary: true,
    });
    return c.json({
      reports: reports.map((report) => ({
        id: report.id, mode: report.mode, platform: report.platform,
        boardIds: report.boardIds, sampleCount: report.sampleCount,
        status: report.status, createdAt: report.createdAt,
        overview: (report.report as { overview?: string }).overview ?? "",
      })),
    });
  });

  app.get("/api/v1/tianmo/scan/reports/:id", async (c) => {
    const identity = await identityOf(c);
    if (!identity.userId) return c.json({ error: { code: "LOGIN_REQUIRED", message: "请先登录后使用。" } }, 401);
    const id = Number.parseInt(c.req.param("id"), 10);
    if (!Number.isFinite(id)) return c.json({ error: { code: "INVALID_INPUT", message: "报告 id 不合法" } }, 400);
    const report = await getScanReport(identity.userId, id);
    if (!report) return c.json({ error: { code: "NOT_FOUND", message: "报告不存在" } }, 404);
    return c.json(report);
  });
}
