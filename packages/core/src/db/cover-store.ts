/**
 * 封面：存对象存储，业务表只记键。
 *
 * ── 为什么记键不记 URL ──
 *
 * URL 会随域名、CDN、签名策略变；键不会。把 URL 写进业务表，换一次域名就要
 * 刷全表，而且历史行里那些过期的签名地址还会留在库里骗人。读的时候现签一个
 * 短期地址给前端就行。
 *
 * ── 约束在这里，不在调用方 ──
 *
 * 类型与大小的限制写在这一层：上传接口、生成流程、批量导入都要过同一道，
 * 分散到各个调用点迟早有一条漏掉——而漏掉的那条就是别人塞进来一个 50MB
 * 的 tiff 的入口。
 */
import { GetObjectCommand, PutObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { getS3, bucketName, isSourceStoreEnabled } from "./source-store.js";
import { queryStrict } from "./pool.js";
import { clearAgentMediaPrimary } from "./agent-media-store.js";
import { saveAgentMediaOriginal } from "../agent-media/write.js";

/**
 * 配图的归属：一本书的封面、一个模板资产的封面、或一个角色的画像。
 *
 * 三者共用一套是因为它们本来就是同一件事——"给某个东西配一张图"。
 * 分三套接口只会让类型/大小的限制漏掉一边，而漏掉的那边就是入口。
 *
 * agent 的 id 用 **uid**（agent.uid），不是自增主键：uid 是内容寻址的，
 * 换库、导出再导入都还认得同一个角色。
 */
export type CoverOwner =
  | { readonly kind: "book"; readonly id: string }
  | { readonly kind: "asset"; readonly id: string }
  | { readonly kind: "agent"; readonly id: string };

/** 允许的图片类型。只收这三种——足够覆盖，且都能被浏览器直接显示。 */
const ALLOWED: ReadonlyMap<string, string> = new Map([
  ["image/jpeg", "jpg"],
  ["image/png", "png"],
  ["image/webp", "webp"],
]);

/**
 * 单张上限 5 MB。
 *
 * 封面是 3:4 竖版的展示图，正常压完就几百 KB。给到 5MB 是留余量，
 * 同时挡住「把原始拍摄图直接传上来」这类——那种东西列表页一次加载十几张
 * 就能把用户流量吃光。
 */
export const MAX_COVER_BYTES = 5 * 1024 * 1024;

/** 建议比例：3:4 竖版（书封）。只提示不强制——裁剪该由用户决定。 */
export const COVER_ASPECT = { width: 3, height: 4 } as const;

export class CoverRejected extends Error {
  constructor(readonly reason: "type" | "size" | "storage", message: string) {
    super(message);
    this.name = "CoverRejected";
  }
}

export function coverObjectKey(owner: CoverOwner, extension: string): string {
  // 键里带类型前缀：书和资产可能重名，分开放才不会互相覆盖。
  return `covers/${owner.kind}/${encodeURIComponent(owner.id)}.${extension}`;
}

/**
 * 存一张封面，并把键写回业务表。
 *
 * 同一个归属重复上传会**覆盖**（键只由归属和扩展名决定）：封面是"当前长什么样"，
 * 不是版本历史，留一堆旧图只会占空间。换了扩展名时旧文件会成为孤儿，
 * 所以先把旧键删掉。
 */
export async function putCover(input: {
  readonly owner: CoverOwner;
  readonly body: Uint8Array;
  readonly contentType: string;
}): Promise<{ readonly key: string }> {
  const ownerKind: string = input.owner.kind;
  if (ownerKind === "agent") {
    const saved = await saveAgentMediaOriginal({
      agentUid: input.owner.id, body: input.body, contentType: input.contentType,
      mediaType: "image", source: "upload", purpose: "primary", selectAsPrimary: true,
    });
    return { key: saved.objectKey };
  }
  const extension = ALLOWED.get(input.contentType.toLowerCase().split(";")[0]!.trim());
  if (!extension) {
    throw new CoverRejected("type", `封面只支持 JPG / PNG / WebP，收到的是 ${input.contentType}。`);
  }
  if (input.body.byteLength > MAX_COVER_BYTES) {
    throw new CoverRejected(
      "size",
      `封面不能超过 ${Math.round(MAX_COVER_BYTES / 1024 / 1024)}MB，这张是 ${(input.body.byteLength / 1024 / 1024).toFixed(1)}MB。`,
    );
  }
  const s3 = getS3();
  if (!s3 || !isSourceStoreEnabled()) {
    throw new CoverRejected("storage", "未配置对象存储，封面无处存放。");
  }

  const key = coverObjectKey(input.owner, extension);
  const previous = await readCoverKey(input.owner);

  await s3.send(new PutObjectCommand({
    Bucket: bucketName(),
    Key: key,
    Body: input.body,
    ContentType: input.contentType,
  }));
  await writeCoverKey(input.owner, key);

  // 换过扩展名时旧对象会变成孤儿，顺手清掉。失败不影响这次上传。
  if (ownerKind !== "agent" && previous && previous !== key && !previous.startsWith("covers/revisions/") && !previous.startsWith("agents/")) {
    await s3.send(new DeleteObjectCommand({ Bucket: bucketName(), Key: previous }))
      .catch(() => undefined);
  }
  return { key };
}

/**
 * 表名与主键列。
 *
 * agent 按 **uid** 定位而不是自增 id：uid 是内容寻址的，换库、导出再导入
 * 都还认得同一个角色；自增 id 换个环境就对不上了。
 */
function targetOf(owner: CoverOwner): { readonly table: string; readonly idColumn: string } {
  if (owner.kind === "book") return { table: "book", idColumn: "id" };
  if (owner.kind === "agent") return { table: "agent", idColumn: "uid" };
  return { table: "asset", idColumn: "id" };
}

async function writeCoverKey(owner: CoverOwner, key: string): Promise<void> {
  const { table, idColumn } = targetOf(owner);
  await queryStrict(
    `UPDATE ${table} SET cover_key = $2, updated_at = now() WHERE ${idColumn} = $1`,
    [owner.id, key],
  );
}

export async function readCoverKey(owner: CoverOwner): Promise<string> {
  const { table, idColumn } = targetOf(owner);
  const rows = await queryStrict<{ cover_key: string }>(
    `SELECT cover_key FROM ${table} WHERE ${idColumn} = $1`, [owner.id],
  );
  return rows[0]?.cover_key ?? "";
}

/**
 * 给前端的可访问地址（短期签名）。
 *
 * 不返回永久公开地址：封面跟着书走，而书是**按人隔离**的——一个猜得到的
 * 永久地址等于绕过归属校验。签名一小时够浏览器加载和缓存了。
 */
export async function coverUrl(key: string, expiresInSeconds = 3600, downloadFileName?: string): Promise<string | null> {
  if (!key) return null;
  const s3 = getS3();
  if (!s3) return null;
  try {
    return await getSignedUrl(
      s3,
      new GetObjectCommand({ Bucket: bucketName(), Key: key,
        ...(downloadFileName ? { ResponseContentDisposition: `attachment; filename*=UTF-8''${encodeURIComponent(downloadFileName).replace(/[!'()*]/gu, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)}` } : {}),
      }),
      { expiresIn: expiresInSeconds },
    );
  } catch {
    return null;
  }
}

/**
 * 公开模板封面的**永久**站内路径。
 *
 * 与上面签名地址的分野：签名保护按人隔离的私有书封；模板（asset 表、
 * public+approved）是人人可看的公开内容，走 `/covers/file/asset/:id` 直链，
 * 永不过期。存库的就是这条路径——不含域名，前端按部署环境拼接。
 */
export function coverFilePath(assetId: string | number): string {
  return `/api/v1/covers/file/asset/${assetId}`;
}

/** 按键取封面图本体（永久直链路由用），对象不存在返回 null。 */
export async function readCoverObject(
  key: string,
): Promise<{ body: Uint8Array; contentType: string } | null> {
  if (!key) return null;
  const s3 = getS3();
  if (!s3) return null;
  try {
    const res = await s3.send(new GetObjectCommand({ Bucket: bucketName(), Key: key }));
    if (!res.Body) return null;
    // 包一层新的 Uint8Array：保证底层是定长的 ArrayBuffer（Response BodyInit 要求）
    const body = new Uint8Array(await res.Body.transformToByteArray());
    return { body, contentType: res.ContentType ?? contentTypeFromKey(key) };
  } catch {
    return null;
  }
}

function contentTypeFromKey(key: string): string {
  if (key.endsWith(".png")) return "image/png";
  if (key.endsWith(".webp")) return "image/webp";
  return "image/jpeg";
}

/** 删封面：对象和键一起清。 */
export async function deleteCover(owner: CoverOwner): Promise<void> {
  const ownerKind: string = owner.kind;
  if (ownerKind === "agent") {
    await clearAgentMediaPrimary(owner.id);
    return;
  }
  const key = await readCoverKey(owner);
  if (!key) return;
  const s3 = getS3();
  if (s3 && ownerKind !== "agent" && !key.startsWith("covers/revisions/") && !key.startsWith("agents/")) {
    await s3.send(new DeleteObjectCommand({ Bucket: bucketName(), Key: key }))
      .catch(() => undefined);
  }
  await writeCoverKey(owner, "");
}

/**
 * 按已有键覆盖对象内容（键与业务表关联不动）。
 *
 * 存量数据治理用：比如「封面一律存缩略图」的迁移——遍历旧键、压缩、原地覆盖。
 * 呼叫方自己保证键合法（本函数不做 covers/ 前缀之外的白名单校验）。
 */
export async function putCoverObjectByKey(key: string, body: Uint8Array, contentType: string): Promise<void> {
  const s3 = getS3();
  if (!s3) throw new CoverRejected("storage", "未配置对象存储，封面无处存放。");
  await s3.send(new PutObjectCommand({ Bucket: bucketName(), Key: key, Body: body, ContentType: contentType }));
}

/** Immutable candidate bytes and trace metadata; this never changes an entity association. */
export async function putCoverRevision(key: string, body: Uint8Array, contentType: string): Promise<void> {
  if (!key.startsWith("covers/revisions/") || key.split("/").includes("..")) throw new Error("封面版本键无效");
  const s3 = getS3();
  if (!s3) throw new CoverRejected("storage", "对象存储尚未配置，无法保存封面");
  await s3.send(new PutObjectCommand({ Bucket: bucketName(), Key: key, Body: body, ContentType: contentType }));
}
