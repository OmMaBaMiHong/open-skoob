import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { Hono } from "hono";
import { zipSync } from "fflate";
import { isMemberOf } from "./user-routes.js";

export interface CatalogItemManifest {
  readonly id: string;
  readonly type: "template" | "skill";
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly author?: string;
  readonly category?: string;
  readonly requiresMembership: boolean;
  readonly minAppVersion?: string;
  readonly files?: ReadonlyArray<string>;
  readonly sha256?: Record<string, string>;
}

export interface CatalogItem extends CatalogItemManifest {
  readonly kind: "template" | "skill";
}

const MEMBERSHIP_REQUIRED = "MEMBERSHIP_REQUIRED";

async function listCatalogItems(contentRoot: string, kind: "template" | "skill"): Promise<CatalogItem[]> {
  const dir = join(contentRoot, kind === "template" ? "templates" : "skills");
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const items: CatalogItem[] = [];
  for (const entry of entries) {
    if (entry.isDirectory() === false && entry.isSymbolicLink() === false) continue;
    const manifestPath = join(dir, entry.name, "manifest.json");
    try {
      const manifest = JSON.parse(await readFile(manifestPath, "utf-8")) as CatalogItemManifest;
      if (manifest.type !== kind) continue;
      items.push({ ...manifest, kind });
    } catch {
      // 跳过没有 manifest 或 manifest 损坏的目录
    }
  }
  return items.sort((a, b) => a.id.localeCompare(b.id));
}

async function findItem(contentRoot: string, kind: "template" | "skill", id: string): Promise<{ item: CatalogItem; dir: string } | null> {
  const dir = join(contentRoot, kind === "template" ? "templates" : "skills", id);
  try {
    const manifest = JSON.parse(await readFile(join(dir, "manifest.json"), "utf-8")) as CatalogItemManifest;
    if (manifest.type !== kind) return null;
    return { item: { ...manifest, kind }, dir };
  } catch {
    return null;
  }
}

async function listFilesRecursive(root: string): Promise<Array<{ path: string; data: Uint8Array }>> {
  const out: Array<{ path: string; data: Uint8Array }> = [];
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        const rel = relative(root, full).split(sep).join("/");
        out.push({ path: rel, data: new Uint8Array(await readFile(full)) });
      }
    }
  };
  await walk(root);
  return out;
}

export function createContentCatalogRoutes(options: { readonly projectRoot: string }): Hono {
  const app = new Hono();
  const contentRoot = process.env.SKOOB_CONTENT_DIR || join(options.projectRoot, "official-content");

  const list = async (c: import("hono").Context, kind: "template" | "skill") => {
    const items = await listCatalogItems(contentRoot, kind);
    return c.json({ items });
  };

  const detail = async (c: import("hono").Context, kind: "template" | "skill") => {
    const id = c.req.param("id") ?? "";
    const found = await findItem(contentRoot, kind, id);
    if (found === null) return c.json({ error: "Not found" }, 404);
    return c.json(found.item);
  };

  const download = async (c: import("hono").Context, kind: "template" | "skill") => {
    const id = c.req.param("id") ?? "";
    const found = await findItem(contentRoot, kind, id);
    if (found === null) return c.json({ error: "Not found" }, 404);

    // 门禁按**请求**判定：身份来自请求头，会员状态读库。
    if (!await isMemberOf(c)) {
      return c.json({ error: MEMBERSHIP_REQUIRED, message: "会员可下载官方模板与 Skill，请先在官网开通会员。" }, 403);
    }

    const files = await listFilesRecursive(found.dir);
    const zippable: Record<string, Uint8Array> = {};
    for (const file of files) zippable[file.path] = file.data;
    const zipped = zipSync(zippable, { level: 6 });
    return c.body(zipped as unknown as ArrayBuffer, 200, {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="${kind}-${id}.zip"`,
    });
  };

  const install = async (c: import("hono").Context, kind: "template" | "skill") => {
    const installRoot = process.env.SKOOB_CONTENT_INSTALL_DIR;
    if (installRoot === undefined || installRoot === "") {
      return c.json({ error: "INSTALL_DIR_NOT_CONFIGURED", message: "当前部署未开启本地安装目录。" }, 400);
    }
    const id = c.req.param("id") ?? "";
    const found = await findItem(contentRoot, kind, id);
    if (found === null) return c.json({ error: "Not found" }, 404);

    // 门禁按**请求**判定：身份来自请求头，会员状态读库。
    if (!await isMemberOf(c)) {
      return c.json({ error: MEMBERSHIP_REQUIRED, message: "会员可安装官方模板与 Skill，请先在官网开通会员。" }, 403);
    }

    const targetDir = join(installRoot, kind === "template" ? "templates" : "skills", id);
    await rm(targetDir, { recursive: true, force: true });
    await mkdir(targetDir, { recursive: true });
    await cp(found.dir, targetDir, { recursive: true });
    await writeFile(join(targetDir, "manifest.json"), JSON.stringify(found.item, null, 2), "utf-8");
    // 只回部署内的相对位置：installDir 是服务器本机路径，不出边界。
    return c.json({ ok: true, installDir: `${kind}s/${id}`, item: found.item });
  };

  app.get("/api/v1/catalog/templates", (c) => list(c, "template"));
  app.get("/api/v1/catalog/templates/:id", (c) => detail(c, "template"));
  app.get("/api/v1/catalog/templates/:id/download", (c) => download(c, "template"));
  app.post("/api/v1/catalog/templates/:id/install", (c) => install(c, "template"));
  app.get("/api/v1/catalog/skills", (c) => list(c, "skill"));
  app.get("/api/v1/catalog/skills/:id", (c) => detail(c, "skill"));
  app.get("/api/v1/catalog/skills/:id/download", (c) => download(c, "skill"));
  app.post("/api/v1/catalog/skills/:id/install", (c) => install(c, "skill"));

  return app;
}
