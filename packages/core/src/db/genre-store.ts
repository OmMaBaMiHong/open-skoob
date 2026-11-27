/**
 * 流派模板的内容存取。
 *
 * 现状是：45 个流派以 `.md` 躺在 `packages/core/genres/`，启动时导入 Neo4j，
 * 而 `asset` 表里一条都没有——模板页只能显示名字，点进去拿不到东西。
 * 更麻烦的是「跟着代码走」：用户上传的流派没地方放，换个部署也带不走。
 *
 * 这里把内容放进对象存储，`asset.blob_key` 指过去。于是：
 *   内置流派  随代码发布 → 启动时登记（内容一并入对象存储）
 *   用户流派  上传即登记，和内置走同一条路
 * 两者在库里长得一样，模板页不必分两种来源各读一遍。
 */
import { GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { getS3, bucketName, isSourceStoreEnabled } from "./source-store.js";

/** 对象键。按类型分目录，跟母本、书内文件同一套前缀习惯。 */
export function genreObjectKey(slug: string): string {
  return `genres/${slug}.md`;
}

export async function putGenreContent(slug: string, content: string): Promise<string | null> {
  const s3 = getS3();
  if (!s3 || !isSourceStoreEnabled()) return null;
  const key = genreObjectKey(slug);
  await s3.send(new PutObjectCommand({
    Bucket: bucketName(),
    Key: key,
    Body: content,
    ContentType: "text/markdown; charset=utf-8",
  }));
  return key;
}

export async function readGenreContent(slug: string): Promise<string | null> {
  const s3 = getS3();
  if (!s3) return null;
  try {
    const res = await s3.send(new GetObjectCommand({
      Bucket: bucketName(),
      Key: genreObjectKey(slug),
    }));
    return (await res.Body?.transformToString()) ?? null;
  } catch {
    // 对象不在（老数据、或没配对象存储）——调用方回落到内置文件。
    return null;
  }
}
