/**
 * 翻译项目与互动叙事（story-graph）路由 —— 从 server.ts 抽出的第一批。
 *
 * 抽取原则（审计 C1）：只搬**边界干净的连续簇**，零行为变化——
 * 路由体逐字来自 server.ts，仅把闭包变量 root 换成注入参数。
 * server.ts 从 14k+ 行开始瘦身，每一簇独立提交、可独立回滚。
 */
import { Hono } from "hono";
import { ApiError } from "./errors.js";
import { resolveProjectImageFile, safeUploadFileName, parseDataUrl } from "./server.js";
import { toPosixPath } from "@skoob/core";
import { mkdir, writeFile, readdir, stat } from "node:fs/promises";
import { relative } from "node:path";
import { isSafeBookId } from "./safety.js";
import { currentIdentity } from "./auth-context.js";
import { analyzeEmotionalArcs, analyzePathDistribution, applyGraphDelta, buildPlayableHtml, createLLMClient, createLLMTranslationModel, createTranslationProjectFromFile, defaultNodeImageDeps, exportInk, generateNodeImage, loadProjectConfig, loadStoryGraph, loadTranslationChapter, loadTranslationManifest, reviewStoryGraph, runTranslationProject, writeTranslationExport } from "@skoob/core";
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

export function registerTranslationAndStoryGraphRoutes(
  app: Hono,
  options: {
    readonly root: string;
    /** createApp 内部的配置读取（带缓存语义），保持与其他路由同一份。 */
    readonly loadCurrentProjectConfig: () => Promise<{ llm: Parameters<typeof createLLMClient>[0] & { model: string } }>;
    /** 测试注入的节点图像生成器（server overrides.nodeImageGenerator）。 */
    readonly nodeImageGenerator?: unknown;
  },
): void {
  const { root } = options;
  const loadCurrentProjectConfig = options.loadCurrentProjectConfig;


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
  app.use("/api/v1/translations/:id", workspaceGuard("translations"));
  app.use("/api/v1/translations/:id/*", workspaceGuard("translations"));
  app.use("/api/v1/projects/:id", workspaceGuard("interactive-films"));
  app.use("/api/v1/projects/:id/*", workspaceGuard("interactive-films"));

  app.post("/api/v1/translations/upload", async (c) => {
    const body: { filename?: string; dataUrl?: string } = await c.req.json().catch(() => ({}));
    const result = await storeTranslationUpload(root, body);
    return c.json(result);
  });

  app.post("/api/v1/translations/create", async (c) => {
    const body: {
      filePath?: string;
      sourceLanguage?: string;
      targetLanguage?: string;
      title?: string;
      segmentMaxChars?: number;
    } = await c.req.json().catch(() => ({}));
    if (!body.filePath?.trim()) {
      return c.json({ error: { code: "MISSING_FILE_PATH", message: "filePath is required" } }, 400);
    }
    if (!body.sourceLanguage?.trim() || !body.targetLanguage?.trim()) {
      return c.json({ error: { code: "MISSING_LANGUAGES", message: "sourceLanguage and targetLanguage are required" } }, 400);
    }
    const result = await createTranslationProjectFromFile(root, {
      filePath: body.filePath,
      sourceLanguage: body.sourceLanguage,
      targetLanguage: body.targetLanguage,
      title: body.title,
      segmentMaxChars: body.segmentMaxChars,
    });
    return c.json({
      ...result,
      projectId: result.manifest.id,
      title: result.manifest.title,
    });
  });

  app.get("/api/v1/translations/:id", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) {
      return c.json({ error: { code: "INVALID_ID", message: `invalid translation id: ${id}` } }, 400);
    }
    try {
      const manifest = await loadTranslationManifest(root, id);
      const reportPath = join(root, "translations", id, "review-report.md");
      const report = await readFile(reportPath, "utf-8").catch(() => "");
      const chapters = await Promise.all(manifest.chapters.map(async (chapter) => {
        const source = await loadTranslationChapter(root, chapter.sourcePath);
        const translated = await loadTranslationChapter(root, chapter.translatedPath).catch(() => ({
          ...source,
          segments: [],
        }));
        const targets = new Map(translated.segments.map((segment) => [segment.index, segment]));
        return {
          number: chapter.number,
          title: chapter.title,
          status: chapter.status,
          segments: source.segments.map((segment) => ({
            index: segment.index,
            source: segment.source,
            target: targets.get(segment.index)?.target ?? "",
            notes: targets.get(segment.index)?.notes ?? "",
          })),
        };
      }));
      return c.json({ manifest, report, chapters });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return c.json({ error: { code: "NOT_FOUND", message: `translation project not found for ${id}` } }, 404);
      }
      throw error;
    }
  });

  app.post("/api/v1/translations/:id/run", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) {
      return c.json({ error: { code: "INVALID_ID", message: `invalid translation id: ${id}` } }, 400);
    }
    const body: { batchSize?: number; maxTokens?: number } = await c.req.json().catch(() => ({}));
    try {
      const currentConfig = await loadCurrentProjectConfig();
      const model = createLLMTranslationModel({
        client: createLLMClient(currentConfig.llm),
        model: currentConfig.llm.model,
        maxTokens: body.maxTokens,
      });
      const result = await runTranslationProject(root, id, {
        model,
        batchSize: body.batchSize,
      });
      return c.json(result);
    } catch (error) {
      if (error instanceof ApiError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      const isUpstream = /API|LLM|provider|upstream|temporarily unavailable|rate limit|quota|fetch failed|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|503|502|504/i.test(message);
      throw new ApiError(
        isUpstream ? 502 : 500,
        "TRANSLATION_RUN_FAILED",
        message || "Translation run failed.",
      );
    }
  });

  app.post("/api/v1/translations/:id/export", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) {
      return c.json({ error: { code: "INVALID_ID", message: `invalid translation id: ${id}` } }, 400);
    }
    const body: { format?: "txt" | "md" | "epub" } = await c.req.json().catch(() => ({}));
    // outputPath 由服务端定死在项目 exports/ 下，客户端传了也不认——
    // 那是「HTTP 请求在服务器任意路径写文件」的注入点。
    const result = await writeTranslationExport(root, id, {
      format: body.format ?? "md",
    });
    return c.json(result);
  });

  app.post("/api/v1/projects/:id/story-graph/delta", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) {
      return c.json({ error: { code: "INVALID_ID", message: `invalid project id: ${id}` } }, 400);
    }
    const { delta } = await c.req.json<{ delta: unknown }>();
    const { graph, rev } = await applyGraphDelta({ projectRoot: root, projectId: id, delta: delta as never });
    return c.json({ rev, graph });
  });

  app.get("/api/v1/projects/:id/story-graph", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) {
      return c.json({ error: { code: "INVALID_ID", message: `invalid project id: ${id}` } }, 400);
    }
    const graphPath = join(root, "interactive-films", id, "story-graph.json");
    try {
      const raw = await readFile(graphPath, "utf-8");
      return c.json(JSON.parse(raw));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return c.json({ error: { code: "NOT_FOUND", message: `story graph not found for ${id}` } }, 404);
      }
      throw error;
    }
  });

  app.get("/api/v1/projects/:id/export", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) {
      return c.json({ error: { code: "INVALID_ID", message: `invalid project id: ${id}` } }, 400);
    }
    const projectDir = join(root, "interactive-films", id);
    try {
      await access(projectDir);
      const archive = gzipSync(await buildTarArchive(projectDir, id));
      return new Response(new Uint8Array(archive), {
        headers: {
          "Content-Type": "application/gzip",
          "Content-Disposition": `attachment; filename="${encodeURIComponent(id)}.tar.gz"`,
        },
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return c.json({ error: { code: "NOT_FOUND", message: `interactive film project not found for ${id}` } }, 404);
      }
      throw error;
    }
  });

  app.get("/api/v1/projects/:id/story-graph/validation", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) {
      return c.json({ error: { code: "INVALID_ID", message: `invalid project id: ${id}` } }, 400);
    }
    const graph = await loadStoryGraph(root, id);
    if (!graph) {
      return c.json({ error: { code: "NOT_FOUND", message: `story graph not found for ${id}` } }, 404);
    }
    return c.json(reviewStoryGraph(graph));
  });

  app.get("/api/v1/projects/:id/story-graph/analysis", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) return c.json({ error: { code: "INVALID_ID", message: `invalid project id: ${id}` } }, 400);
    const graph = await loadStoryGraph(root, id);
    if (!graph) return c.json({ error: { code: "NOT_FOUND", message: `story graph not found for ${id}` } }, 404);
    return c.json({ report: reviewStoryGraph(graph), arcs: analyzeEmotionalArcs(graph), distribution: analyzePathDistribution(graph) });
  });

  app.get("/api/v1/projects/:id/export/json", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) return c.json({ error: { code: "INVALID_ID", message: `invalid project id: ${id}` } }, 400);
    const graph = await loadStoryGraph(root, id);
    if (!graph) return c.json({ error: { code: "NOT_FOUND", message: `story graph not found for ${id}` } }, 404);
    return new Response(JSON.stringify(graph, null, 2), {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": attachmentDisposition(`${id}.story-graph.json`),
      },
    });
  });

  app.get("/api/v1/projects/:id/export/ink", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) return c.json({ error: { code: "INVALID_ID", message: `invalid project id: ${id}` } }, 400);
    const graph = await loadStoryGraph(root, id);
    if (!graph) return c.json({ error: { code: "NOT_FOUND", message: `story graph not found for ${id}` } }, 404);
    return new Response(exportInk(graph), {
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Disposition": attachmentDisposition(`${id}.ink`),
      },
    });
  });

  app.get("/api/v1/projects/:id/export/html", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) return c.json({ error: { code: "INVALID_ID", message: `invalid project id: ${id}` } }, 400);
    const graph = await loadStoryGraph(root, id);
    if (!graph) return c.json({ error: { code: "NOT_FOUND", message: `story graph not found for ${id}` } }, 404);
    const assetDataUris: Record<string, string> = {};
    for (const node of graph.nodes) {
      const ref = node.imageSlot?.assetRef;
      if (!ref || assetDataUris[ref]) continue;
      try {
        const file = resolveProjectImageFile(root, ref);
        const buf = await readFile(file.resolved);
        assetDataUris[ref] = `data:${file.contentType};base64,${buf.toString("base64")}`;
      } catch (err) {
        console.warn(`[studio] export/html: skipping assetRef "${ref}" —`, err);
      }
    }
    return new Response(buildPlayableHtml(graph, { assetDataUris }), {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Disposition": attachmentDisposition(`${id}.html`),
      },
    });
  });

  app.post("/api/v1/projects/:id/nodes/:nodeId/image", async (c) => {
    const id = c.req.param("id");
    const nodeId = c.req.param("nodeId");
    if (!isSafeBookId(id)) {
      return c.json({ error: { code: "INVALID_ID", message: `invalid project id: ${id}` } }, 400);
    }
    const graph = await loadStoryGraph(root, id);
    const node = graph?.nodes.find((n) => n.id === nodeId);
    if (!node) {
      return c.json({ error: { code: "NODE_NOT_FOUND", message: `node ${nodeId} not found` } }, 404);
    }
    const deps = (options.nodeImageGenerator as Awaited<ReturnType<typeof defaultNodeImageDeps>> | undefined) ?? (await defaultNodeImageDeps(root));
    const { assetRef, delta } = await generateNodeImage({ projectRoot: root, projectId: id, node, deps });
    const { rev } = await applyGraphDelta({ projectRoot: root, projectId: id, delta });
    return c.json({ assetRef, rev });
  });
}

/* ── 随路由搬来的专用助手（server 内已无其他使用者）── */

function attachmentDisposition(fileName: string): string {
  const safeAscii = fileName.replace(/[^A-Za-z0-9._-]+/g, "_") || "download";
  return `attachment; filename="${safeAscii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}


async function buildTarArchive(sourceDir: string, packageRootName: string): Promise<Buffer> {
  const files = await listArchiveFiles(sourceDir);
  const chunks: Buffer[] = [];
  for (const file of files) {
    const payload = await readFile(join(sourceDir, file));
    const archiveName = normalizeArchivePath(join(packageRootName, file));
    chunks.push(createTarHeader(archiveName, payload.byteLength));
    chunks.push(payload);
    const padding = (512 - (payload.byteLength % 512)) % 512;
    if (padding > 0) chunks.push(Buffer.alloc(padding));
  }
  chunks.push(Buffer.alloc(1024));
  return Buffer.concat(chunks);
}


async function storeTranslationUpload(
  root: string,
  payload: { readonly filename?: string; readonly dataUrl?: string },
): Promise<{ readonly storedPath: string; readonly size: number; readonly mimeType: string }> {
  const filename = safeUploadFileName(payload.filename || "translation-source");
  if (!payload.dataUrl) {
    throw new ApiError(400, "INVALID_TRANSLATION_UPLOAD", "Translation upload is missing dataUrl");
  }
  const parsed = parseDataUrl(payload.dataUrl);
  if (parsed.buffer.byteLength > MAX_TRANSLATION_UPLOAD_BYTES) {
    throw new ApiError(413, "TRANSLATION_UPLOAD_TOO_LARGE", `${filename} exceeds ${MAX_TRANSLATION_UPLOAD_BYTES} bytes`);
  }
  // 翻译原件走门面（uploads/ 段）：平台进对象存储，本地 dev 落盘同旧。
  const { writeFile: writeManaged, mkdir: mkdirManaged } = await import("@skoob/core");
  const uploadDir = join(root, "uploads", "translation");
  await mkdirManaged(uploadDir, { recursive: true });
  const storedName = `${Date.now()}-${filename}`;
  const storedPath = join(uploadDir, storedName);
  await writeManaged(storedPath, parsed.buffer);
  return {
    storedPath: toPosixPath(relative(root, storedPath)),
    size: parsed.buffer.byteLength,
    mimeType: parsed.mimeType,
  };
}

async function listArchiveFiles(dir: string, prefix = ""): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.name === ".DS_Store") continue;
    const relativePath = prefix ? join(prefix, entry.name) : entry.name;
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...await listArchiveFiles(fullPath, relativePath));
    } else if (entry.isFile()) {
      files.push(normalizeArchivePath(relativePath));
    } else {
      const info = await stat(fullPath).catch(() => null);
      if (info?.isFile()) files.push(normalizeArchivePath(relativePath));
    }
  }
  return files.sort((a, b) => a.localeCompare(b));
}

function normalizeArchivePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\/+/g, "");
}

const MAX_TRANSLATION_UPLOAD_BYTES = 80 * 1024 * 1024;

function createTarHeader(name: string, size: number): Buffer {
  const header = Buffer.alloc(512, 0);
  writeTarString(header, 0, 100, name);
  writeTarOctal(header, 100, 8, 0o644);
  writeTarOctal(header, 108, 8, 0);
  writeTarOctal(header, 116, 8, 0);
  writeTarOctal(header, 124, 12, size);
  writeTarOctal(header, 136, 12, Math.floor(Date.now() / 1000));
  header.fill(0x20, 148, 156);
  header[156] = "0".charCodeAt(0);
  writeTarString(header, 257, 6, "ustar");
  writeTarString(header, 263, 2, "00");
  let checksum = 0;
  for (const byte of header) checksum += byte;
  writeTarOctal(header, 148, 8, checksum);
  return header;
}

function writeTarString(header: Buffer, offset: number, length: number, value: string): void {
  const encoded = Buffer.from(value);
  if (encoded.byteLength > length) {
    throw new Error(`Archive path is too long for tar header: ${value}`);
  }
  encoded.copy(header, offset);
}

function writeTarOctal(header: Buffer, offset: number, length: number, value: number): void {
  const text = value.toString(8).padStart(length - 1, "0").slice(-(length - 1));
  header.write(text, offset, length - 1, "ascii");
  header[offset + length - 1] = 0;
}
