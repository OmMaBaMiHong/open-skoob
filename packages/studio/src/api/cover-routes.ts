import { agentAccessGate, assetAccessGate, canEditResource, graphAccessGate } from "./resource-access.js";
import sharp from "sharp";
/**
 * 封面：上传 / 生成 / 删除。
 *
 * 书和模板资产走同一套——它们对用户是同一件事（"这个东西长什么样"），
 * 分两套接口只会让前端写两遍、也让限制漏一边。
 *
 * ── 归属 ──
 *
 * 改书的封面要**是这本书的主人**。封面跟着书走，而书是按人隔离的；
 * 只在列表上过滤、改的时候不校验，等于门没锁只是没挂牌子。
 * 公开模板只公开展示；编辑需要创建者或平台管理员权限。
 */
import type { Hono, Context } from "hono";
import {
  putCover, deleteCover, readCoverKey, coverUrl, coverFilePath, readCoverObject,
  CoverRejected, MAX_COVER_BYTES, COVER_ASPECT,
  getAsset, getAgent, readBook, query, isSourceStoreEnabled,
  type CoverOwner,
} from "@skoob/core/db";
import { identityOf } from "./auth-context.js";
import { saveAgentMediaOriginal } from "@skoob/core";

/**
 * asset 的 id 可能是数字主键，也可能是 slug（前端流派库返回的是 slug）。
 * 传 slug 时先查库转成数字 id，否则 cover_key 是 bigint 字段会报类型错误。
 */
async function resolveAssetId(id: string): Promise<string> {
  if (/^\d+$/.test(id)) return id;
  // slug 可能对应 genre / agent / team 等类型，逐个尝试
  for (const type of ["genre", "agent", "team", "book", "setting"] as const) {
    const asset = await getAsset(type, id).catch(() => null);
    if (asset) return asset.id;
  }
  return id;
}

export interface CoverRouteDeps {
  readonly generateBook?: (input: { title: string; genre: string; synopsis: string; prompt: string }) => Promise<{ buffer: Buffer; contentType: string }>;
  /**
   * 按提示词生成一张封面。由 server 注入——生成要用当前用户的生图配置，
   * 那套解析在 server 那边（buildPipelineConfig 一带），不该在这里重来一遍。
   */
  readonly generate: (input: {
    readonly prompt: string;
    readonly size: string;
  }) => Promise<{ readonly buffer: Buffer; readonly contentType: string }>;
}

/**
 * 生成尺寸按用途分。
 *
 * 书封与模板是 3:4 竖版；**角色画像是方形**——它显示在头像位（圆形裁剪）
 * 和档案卡里，竖版会把脸切掉一半。用同一个尺寸省事，但省下的那点事要
 * 用户每次自己裁回来。
 */
const GENERATE_SIZE: Readonly<Record<CoverOwner["kind"], string>> = {
  book: "768x1024",
  asset: "768x1024",
  agent: "1024x1024",
};

/**
 * 封面入库即压成缩略图（2026-09-27 老板拍板：封面不重要，只存缩略）。
 *
 * 宽 240 上限（竖版 3:4 落地约 240×320）、WebP q78——正常封面落盘 20~40KB，
 * 图谱/列表页一次加载几百张也不卡。原图信息不再保留；压不动的坏图原样返回，
 * 交给 putCover 的类型校验拒绝。
 */
export async function shrinkToThumbnail(body: Uint8Array): Promise<{ body: Uint8Array; contentType: string }> {
  try {
    const webp = await sharp(Buffer.from(body))
      .rotate()
      .resize({ width: 240, withoutEnlargement: true })
      .webp({ quality: 78 })
      .toBuffer();
    return { body: new Uint8Array(webp), contentType: "image/webp" };
  } catch {
    return { body, contentType: "application/octet-stream" };
  }
}

/** Validate the decoded image format while preserving the exact source bytes. */
async function inspectAgentImage(body: Uint8Array): Promise<string> {
  try {
    const image = sharp(Buffer.from(body), { failOn: "warning", animated: true });
    const metadata = await image.metadata();
    const contentType = metadata.format === "jpeg" ? "image/jpeg"
      : metadata.format === "png" ? "image/png"
        : metadata.format === "webp" ? "image/webp" : null;
    if (!contentType || !metadata.width || !metadata.height) {
      throw new Error("unsupported image format");
    }
    await image.stats(); // Decode pixels as well as the header to reject truncated/fabricated images.
    return contentType;
  } catch {
    throw new CoverRejected("type", "角色图片必须是可完整解码的 JPG、PNG 或 WebP 图片。");
  }
}

function rejected(c: Context, error: unknown) {
  if (error instanceof CoverRejected) {
    const status = error.reason === "storage" ? 503 : 400;
    return c.json({ error: `COVER_${error.reason.toUpperCase()}`, message: error.message }, status);
  }
  return c.json({
    error: "COVER_FAILED",
    message: error instanceof Error ? error.message : String(error),
  }, 500);
}

export function registerCoverRoutes(app: Hono, deps: CoverRouteDeps): void {
  /** 这个人能不能改这个封面。 */
  const canEdit = async (c: Context, owner: CoverOwner): Promise<string | null> => {
    const resolved = await resolveOwner(owner);
    return await canEditResource(c, resolved.kind, resolved.id) ? null : "无权修改该资源的封面。";
  };

  const ownerOf = (c: Context): CoverOwner => {
    const raw = c.req.param("kind");
    const kind: CoverOwner["kind"] = raw === "asset" || raw === "agent" ? raw : "book";
    return { kind, id: decodeURIComponent(c.req.param("id") ?? "") };
  };

  /** asset 的 id 可能是 slug，需要解析成数字主键。 */
  const resolveOwner = async (owner: CoverOwner): Promise<CoverOwner> => {
    if (owner.kind !== "asset") return owner;
    return { kind: owner.kind, id: await resolveAssetId(owner.id) };
  };

  /**
   * kind=book 背后是两种实体：**用户书**（book 表，按人隔离）和
   * **内置天王模板**（asset 表、creator 为空，book 表里没有它的行）。
   * 封面必须落在实体自己所在的表——内置模板返回它在 asset 表的归属，
   * 上传/读取/删除都按 asset 走；用户书保持 kind=book 走 book 表。
   * 这样每张封面只写一张表，不再需要"写两处再补一笔"的双写。
   */
  const builtinTemplateBookId = async (owner: CoverOwner): Promise<string | null> => {
    if (owner.kind !== "book" || !/^\d+$/.test(owner.id)) return null;
    const rows = await query<{ id: string }>(
      `SELECT id FROM asset WHERE type = 'book' AND id = $1 AND creator_user_id IS NULL`,
      [owner.id],
    ).catch(() => []);
    return rows[0]?.id ?? null;
  };

  const resolveStorageOwner = async (owner: CoverOwner): Promise<CoverOwner> => {
    if (owner.kind !== "book") return owner;
    const assetId = await builtinTemplateBookId(owner);
    return assetId ? { kind: "asset", id: assetId } : owner;
  };

  /** 内置模板的封面公开且永不过期：给 asset 行维护 cover_url（站内路径，不含域名）。 */
  const syncCoverUrl = async (owner: CoverOwner, key: string): Promise<void> => {
    if (owner.kind !== "asset") return;
    const url = key ? coverFilePath(owner.id) : null;
    await query(
      `UPDATE asset SET cover_url = $1, updated_at = now() WHERE id = $2`,
      [url, owner.id],
    ).catch(() => undefined);
  };

  /**
   * 公开模板封面的**永久直链**：不签名、不过期，浏览器可长缓存。
   *
   * 只服务 asset 表里 public+approved 的模板封面（天王模板/流派/智能体原型）。
   * 用户私有书封不在此列——它们按人隔离，照旧走带归属校验的签名地址。
   * 这条路径就是 asset.cover_url 里存的那一个，不含域名，前端按部署环境拼接。
   */


  app.get("/api/v1/covers/file/asset/:id", async (c) => {
    const id = c.req.param("id");
    if (!/^\d+$/.test(id)) return c.json({ url: null }, 404);
    const rows = await query<{ cover_key: string }>(
      `SELECT cover_key FROM asset
       WHERE id = $1 AND type IN ('book', 'genre', 'agent')
         AND visibility = 'public' AND (type='book' OR review_status = 'approved')
         AND coalesce(cover_key, '') <> ''`,
      [id],
    ).catch(() => []);
    const key = rows[0]?.cover_key ?? "";
    const image = await readCoverObject(key);
    if (!image) return c.json({ url: null }, 404);
    const output = c.req.query("thumb") === "1" ? await shrinkToThumbnail(image.body) : image;
    // Node 环境的 Response 直接吃 Buffer
    return new Response(Buffer.from(output.body), {
      status: 200,
      headers: {
        "Cache-Control": "public, max-age=3600",
        "Content-Type": output.contentType,
      },
    });
  });

  /** 封面地址（短期签名）。没设封面返回 null，前端回落到渐变。 */
  app.get("/api/v1/covers/:kind/:id", async (c) => {
    const requested = ownerOf(c);
    const owner = await resolveStorageOwner(await resolveOwner(requested));
    if (owner.kind === "asset") {
      const rows = await query<{ type: string }>("SELECT type FROM asset WHERE id::text=$1", [owner.id]);
      if (!rows[0] || await assetAccessGate(c, rows[0].type, owner.id, false, true)) return c.json({ url: null }, 404);
    } else {
      const denied = owner.kind === "book"
        ? await graphAccessGate(c, owner.id, false, true)
        : await agentAccessGate(c, owner.id);
      if (denied) return c.json({ url: null }, 404);
    }
    const key = await readCoverKey(owner).catch(() => "");
    return c.json({ url: await coverUrl(key), key, aspect: COVER_ASPECT });
  });

  /**
   * 上传封面（multipart，字段名 `file`）。
   *
   * 不设 Content-Type，让浏览器自己生成 multipart 边界——手动设会把边界写死，
   * 服务端解析不出来（这是 fetch + FormData 最常见的一个坑）。
   */
  app.put("/api/v1/covers/:kind/:id", async (c) => {
    // canEdit 认的是**原始**归属（内置模板 vs 用户书的判定在 book 这个 kind 上）；
    // 键和永久路径写进的是**存储归属**所在的表——内置模板落 asset，用户书落 book。
    const requested = ownerOf(c);
    const denied = await canEdit(c, requested);
    if (denied) return c.json({ error: "FORBIDDEN", message: denied }, 403);
    const owner = await resolveStorageOwner(await resolveOwner(requested));

    try {
      const form = await c.req.formData();
      const file = form.get("file");
      if (!(file instanceof File)) {
        return c.json({ error: "NO_FILE", message: "请在 file 字段里带上图片。" }, 400);
      }
      let key: string;
      let mediaId: number | undefined;
      if (owner.kind === "agent") {
        if (!isSourceStoreEnabled()) throw new CoverRejected("storage", "未配置对象存储，角色原图无处保存。");
        const identity = await identityOf(c);
        const bytes = new Uint8Array(await file.arrayBuffer());
        const contentType = await inspectAgentImage(bytes);
        const saved = await saveAgentMediaOriginal({
          agentUid: owner.id, body: bytes, contentType,
          mediaType: "image", source: "upload", view: String(form.get("view") ?? "").trim(),
          purpose: String(form.get("purpose") ?? "primary").trim(), fileName: file.name,
          createdByUserId: identity.userId, selectAsPrimary: true,
        });
        key = saved.objectKey;
        mediaId = saved.media.id;
      } else {
        // 书封和模板封面仍保持既有缩略图策略与大小约定。
        if (file.size > MAX_COVER_BYTES) {
          return c.json({
            error: "COVER_SIZE",
            message: `封面不能超过 ${Math.round(MAX_COVER_BYTES / 1024 / 1024)}MB。`,
          }, 400);
        }
        const shrunk = await shrinkToThumbnail(new Uint8Array(await file.arrayBuffer()));
        ({ key } = await putCover({ owner, ...shrunk }));
      }
      // 一条数据同步更新：asset 表模板在写 cover_key 的同时维护永久路径 cover_url。
      await syncCoverUrl(owner, key);
      return c.json({ ok: true, key, url: await coverUrl(key), aspect: COVER_ASPECT, ...(mediaId ? { mediaId } : {}) });
    } catch (error) {
      return rejected(c, error);
    }
  });

  /**
   * 生成封面。
   *
   * 提示词优先用调用方给的；没给就按标题和简介拼一个——用户点「生成封面」时
   * 多半不想先想一段提示词。
   */
  app.post("/api/v1/covers/:kind/:id/generate", async (c) => {
    const requested = ownerOf(c);
    const denied = await canEdit(c, requested);
    if (denied) return c.json({ error: "FORBIDDEN", message: denied }, 403);
    const owner = await resolveStorageOwner(await resolveOwner(requested));

    const body = (await c.req.json().catch(() => null)) as { prompt?: string; view?: string; purpose?: string } | null;
    let prompt = body?.prompt?.trim() ?? "";
    const book = owner.kind === "book" ? await readBook(owner.id) : null;
    const synopsis = book ? [book.config.synopsis, book.config.description, book.config.premise, book.config.idea].find(v => typeof v === "string" && v.trim()) as string | undefined : undefined;
    if (!prompt) {
      /*
       * 角色画像默认按**这个角色的人设**拼提示词，而不是只给个名字——
       * 「叫数据清洁工的人长什么样」模型答不上来，把 persona 给它才有依据。
       */
      if (owner.kind === "agent") {
        const agent = await getAgent(owner.id).catch(() => null);
        const traits = [agent?.persona, agent?.bio].filter(Boolean).join("；").slice(0, 300);
        prompt = `为小说角色「${agent?.name ?? owner.id}」画一张半身肖像：方形构图，`
          + (traits ? `人物设定是${traits}。` : "")
          + "写实插画风格，背景简洁，不要出现任何文字。";
      } else {
        const title = owner.kind === "asset"
          ? (await getAsset("genre", owner.id).catch(() => null))?.title ?? owner.id
          : book?.title ?? owner.id;
        prompt = `为小说《${title}》设计一张竖版书籍封面：${COVER_ASPECT.width}:${COVER_ASPECT.height} 构图，`
          + `题材：${book?.genre ?? ""}。${synopsis ?? ""}。画面有中心主体与氛围，不要出现任何文字。`;
      }
    }

    try {
      if (owner.kind === "agent" && !isSourceStoreEnabled()) {
        throw new CoverRejected("storage", "未配置对象存储，角色原图无处保存。");
      }
      const image = book && deps.generateBook
        ? await deps.generateBook({ title: book.title, genre: book.genre, synopsis: synopsis ?? "", prompt: body?.prompt?.trim() ?? "" })
        : await deps.generate({ prompt, size: GENERATE_SIZE[owner.kind] });
      let key: string;
      let mediaId: number | undefined;
      if (owner.kind === "agent") {
        const identity = await identityOf(c);
        const saved = await saveAgentMediaOriginal({
          agentUid: owner.id, body: new Uint8Array(image.buffer), contentType: image.contentType,
          mediaType: "image", source: "generated", view: body?.view?.trim() ?? "",
          purpose: body?.purpose?.trim() ?? "primary", createdByUserId: identity.userId, selectAsPrimary: true,
        });
        key = saved.objectKey;
        mediaId = saved.media.id;
      } else {
        const shrunk = await shrinkToThumbnail(new Uint8Array(image.buffer));
        ({ key } = await putCover({ owner, ...shrunk }));
      }
      await syncCoverUrl(owner, key);
      return c.json({ ok: true, key, url: await coverUrl(key), prompt, ...(mediaId ? { mediaId } : {}) });
    } catch (error) {
      /*
       * 没配生图服务是**最常见**的一种失败，而底层抛的是
       * "cover endpoint is required..."——对着这句话用户不知道去哪配。
       * 换成一句能照做的。
       */
      const raw = error instanceof Error ? error.message : String(error);
      if (/cover endpoint is required|SKOOB_COVER_BASE_URL/iu.test(raw)) {
        return c.json({
          error: "COVER_NOT_CONFIGURED",
          message: "还没配置生图服务。去「设置 → 模型与密钥」里配好 AI 生图（或设置 SKOOB_COVER_BASE_URL）后再试；也可以直接上传一张封面。",
        }, 400);
      }
      return rejected(c, error);
    }
  });

  app.delete("/api/v1/covers/:kind/:id", async (c) => {
    const requested = ownerOf(c);
    const denied = await canEdit(c, requested);
    if (denied) return c.json({ error: "FORBIDDEN", message: denied }, 403);
    const owner = await resolveStorageOwner(await resolveOwner(requested));
    if (owner.kind === "agent") {
      try { await deleteCover(owner); }
      catch (error) { return rejected(c, error); }
    } else {
      await deleteCover(owner).catch(() => undefined);
    }
    await syncCoverUrl(owner, "");
    // 删掉之后前端回落到渐变，不是空白。
    return c.json({ ok: true, url: null });
  });
}
