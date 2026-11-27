/**
 * 互动影游 —— 列表与创建（Phase 4）。
 *
 * 老 studio 的 FilmWizard 是靠 agent 工具建项目的，没有 REST 的「新建 / 列表」
 * 入口。新前端要把影游做成一个独立模式（首页四个模式之一），就得能：
 *   1. 列出已有的影游项目（`interactive-films/<id>/story-graph.json`）；
 *   2. 从一句前提直接生成一张可玩的分支图。
 *
 * 读图 / 校验 / 分析 / 导出这些已有的路由不动（在 translation-story-routes.ts）。
 *
 * ⚠️ 生成只保证**结构**（1 个 start、≥2 个 branch、≥2 个差异化 ending、
 * 每条路都能到结局，见 core/interactive-film/generate.ts 的 prompt），
 * 内容质量要靠后续迭代。第一版的目标是「能玩、能重玩、能分享」。
 */
import type { Hono } from "hono";
import { currentIdentity } from "./auth-context.js";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createLLMClient, generateStoryGraph, enumerateRuntimePaths,
  type StoryGraph,
} from "@skoob/core";
import { isSafeBookId } from "./safety.js";
import { ApiError } from "./errors.js";
import { writeShare, newToken } from "./simulation-theater/share-store.js";

/** 项目目录：与既有路由（story-graph / export）同一处，不另起一套。 */
function filmsDir(root: string): string {
  return join(root, "interactive-films");
}

function graphPath(root: string, id: string): string {
  return join(filmsDir(root), id, "story-graph.json");
}

/**
 * 标题 → 目录名。
 *
 * 中文标题直接当目录名是可以的（books/ 就是这么做的），只把路径分隔符与
 * 空白挡掉；重名时加时间戳后缀，不覆盖别人的项目。
 */
function slugOf(title: string): string {
  // 只保留字母 / 数字 / 中文 / 连字符 —— 比逐个列举非法字符更不容易写错，
  // 也顺带挡掉路径穿越（`.` 和 `/` 都不在白名单里）。
  const base = title.trim().replace(/[^\p{L}\p{N}-]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  return base || `film-${Date.now()}`;
}

export interface FilmSummary {
  readonly id: string;
  readonly title: string;
  readonly nodes: number;
  readonly endings: number;
  /** 能走通的路径条数（`enumerateRuntimePaths` 会在图过大时截断）。 */
  readonly paths: number;
  readonly pathsTruncated: boolean;
  readonly updatedAt: number;
}

export function registerInteractiveFilmRoutes(
  app: Hono,
  options: {
    readonly root: string;
    readonly loadCurrentProjectConfig: () => Promise<{
      llm: Parameters<typeof createLLMClient>[0] & { model: string };
    }>;
    /** 剧场 → 影游凝练。取料在 theater-distill，映射规则在 core。 */
    readonly distillBook: (bookId: string, projectId: string) => Promise<StoryGraph>;
  },
): void {
  const { root } = options;

  /** 已有的影游项目。平台模式按人列（PG 登记）；本地 dev 扫目录。 */

  /**
   * 工作区归属门禁（平台模式）：:id 直连的路由逐一验主人，别人的项目 404，
   * 不暴露存在性。本地 dev（没配对象存储）没有「别人」，直接放行。
   */
  const workspaceGuard = (domain: "translations" | "interactive-films" | "worlds" | "shorts" | "covers") => {
    return async (c: import("hono").Context, next: () => Promise<void>) => {
      const { canAccessWorkspace, isWorkspaceStorageEnabled } = await import("@skoob/core/db");
      if (isWorkspaceStorageEnabled()) {
        const id = c.req.param("id");
        if (id && !(await canAccessWorkspace(domain, id, currentIdentity().userId))) {
          throw new ApiError(404, "NOT_FOUND", "not found");
        }
      }
      await next();
    };
  };
  app.use("/api/v1/films/:id", workspaceGuard("interactive-films"));
  app.use("/api/v1/films/:id/*", workspaceGuard("interactive-films"));

  app.get("/api/v1/films", async (c) => {
    let ids: string[];
    const { listWorkspaceRoots, isWorkspaceStorageEnabled } = await import("@skoob/core/db");
    if (isWorkspaceStorageEnabled()) {
      ids = (await listWorkspaceRoots("interactive-films", currentIdentity().userId)).map((row) => row.id);
    } else {
      try {
        ids = await readdir(filmsDir(root));
      } catch {
        return c.json({ films: [] });
      }
    }
    const films: FilmSummary[] = [];
    for (const id of ids) {
      try {
        const raw = await readFile(graphPath(root, id), "utf-8");
        const graph = JSON.parse(raw) as StoryGraph;
        const { paths, truncated } = enumerateRuntimePaths(graph);
        films.push({
          id,
          title: graph.title || id,
          nodes: graph.nodes?.length ?? 0,
          endings: graph.endings?.length ?? 0,
          paths: paths.length,
          pathsTruncated: truncated,
          updatedAt: 0,
        });
      } catch {
        // 目录里有非影游的东西 / 图坏了：跳过，不让一个坏项目挡住列表
      }
    }
    return c.json({ films });
  });

  /**
   * 从一句前提生成一部影游。
   *
   * 已存在同名项目时**不覆盖**：加时间戳后缀新建一个。覆盖别人写了一半的图
   * 是不可逆的。
   */
  app.post("/api/v1/films", async (c) => {
    const body = await c.req.json().catch(() => ({})) as { title?: string; premise?: string };
    const title = (body.title ?? "").trim();
    const premise = (body.premise ?? "").trim();
    if (!premise) {
      return c.json({ error: { code: "MISSING_PREMISE", message: "先说一句这部影游讲什么。" } }, 400);
    }

    let id = slugOf(title || premise.slice(0, 20));
    if (!isSafeBookId(id)) id = `film-${Date.now()}`;
    try {
      await readFile(graphPath(root, id), "utf-8");
      id = `${id}-${Date.now()}`;      // 已存在：新建，不覆盖
    } catch {
      // 不存在，正常
    }

    const config = await options.loadCurrentProjectConfig();
    const client = createLLMClient(config.llm);
    let graph: StoryGraph;
    try {
      graph = await generateStoryGraph(client, config.llm.model, {
        projectId: id,
        title: title || premise.slice(0, 20),
        premise,
      });
    } catch (error) {
      return c.json({
        error: { code: "GENERATE_FAILED", message: `分支图生成失败：${(error as Error).message}` },
      }, 502);
    }

    await mkdir(join(filmsDir(root), id), { recursive: true });
    await writeFile(graphPath(root, id), JSON.stringify(graph, null, 2), "utf-8");

    const { paths, truncated } = enumerateRuntimePaths(graph);
    return c.json({
      film: {
        id,
        title: graph.title || id,
        nodes: graph.nodes.length,
        endings: graph.endings.length,
        paths: paths.length,
        pathsTruncated: truncated,
        updatedAt: Date.now(),
      } satisfies FilmSummary,
      graph,
    });
  });

  /**
   * 分享「我走的那条路线」。
   *
   * 与剧场分享的区别：剧场分享出去别人只能**看**一段戏；影游分享出去别人能
   * **自己玩一遍** —— 所以快照里带整张图，不然对方只看到一串选项文字。
   *
   * 存快照不存引用：发出去之后作者再改图，已发的链接仍是当时那一版。
   * 每次分享一个新 token（不同的路线是不同的东西，不该互相覆盖）。
   */
  /**
   * 剧场 → 影游：把一本书已经定稿的内容凝练成影游。
   *
   * 与 POST /films 的区别：那条是**从一句话生成**（调模型编一个故事），
   * 这条是**从已有素材凝练**（一场戏一个节点、群里的发言就是台词、
   * 真的被打回过的步骤才成为分支）。后者不调模型——料都在手上，
   * 让模型再编一遍，编出来的和推演出来的对不上，那就白推了。
   */
  app.post("/api/v1/books/:bookId/distill-film", async (c) => {
    const bookId = c.req.param("bookId");
    if (!isSafeBookId(bookId)) {
      return c.json({ error: { code: "INVALID_BOOK_ID", message: `书 id 不合法：${bookId}` } }, 400);
    }
    let id = slugOf(bookId);
    if (!isSafeBookId(id)) id = `film-${Date.now()}`;
    try {
      await readFile(graphPath(root, id), "utf-8");
      id = `${id}-${Date.now()}`;      // 已存在：新建一版，不覆盖上一次凝练
    } catch {
      // 不存在，正常
    }

    try {
      const graph = await options.distillBook(bookId, id);
      if (graph.nodes.length === 0) {
        return c.json({
          error: {
            code: "NOTHING_TO_DISTILL",
            message: "这本书还没有可凝练的素材：需要先有推演群聊或定稿章节。",
          },
        }, 400);
      }
      await mkdir(join(filmsDir(root), id), { recursive: true });
      await writeFile(graphPath(root, id), JSON.stringify(graph, null, 2), "utf-8");
      return c.json({
        film: {
          id, title: graph.title,
          nodes: graph.nodes.length,
          characters: graph.characters.length,
          endings: graph.endings.length,
        },
      }, 201);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return c.json({ error: { code: "DISTILL_FAILED", message } }, 500);
    }
  });

  app.post("/api/v1/films/:id/share", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) {
      return c.json({ error: { code: "INVALID_ID", message: "项目 id 非法" } }, 400);
    }
    let graph: StoryGraph;
    try {
      graph = JSON.parse(await readFile(graphPath(root, id), "utf-8")) as StoryGraph;
    } catch {
      return c.json({ error: { code: "NOT_FOUND", message: "这部影游不存在" } }, 404);
    }

    const body = await c.req.json().catch(() => ({})) as {
      steps?: unknown; endingId?: string;
    };
    const steps = (Array.isArray(body.steps) ? body.steps : [])
      .filter((x): x is Record<string, unknown> => !!x && typeof x === "object")
      .map((x) => ({
        nodeId: String(x.nodeId ?? ""),
        choiceId: String(x.choiceId ?? ""),
        choiceText: String(x.choiceText ?? ""),
      }))
      .filter((x) => x.nodeId && x.choiceId);

    const token = newToken();
    await writeShare(root, {
      token,
      kind: "film",
      filmId: id,
      title: graph.title || id,
      graph,
      steps,
      endingId: typeof body.endingId === "string" ? body.endingId : "",
      createdAt: Date.now(),
    });
    return c.json({ share: { token, createdAt: Date.now() } });
  });
}
