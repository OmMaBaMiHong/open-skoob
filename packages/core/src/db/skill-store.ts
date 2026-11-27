/**
 * 技能/模板归档 —— 拆书与写书的最终产出。
 *
 * 天王模板（`novel-source-<slug>-<rev12>`）是拆一本书几小时的结果：整本的
 * 逆向大纲、循环、伏笔线、178 份智能体档案，全在 `novel-skill.json` 里
 * （单份 300KB 上下）。它此前**只在本地磁盘**：
 *
 *   - 图谱里那个 Skill 节点只有 462 字节的描述（SKILL.md 的正文），
 *     不是模板本体——拿它重建不出任何东西；
 *   - `asset` 表里有一行登记，`blob_key` 指的是**母本原文**，不是模板；
 *   - 于是换台机器、误删 `.skoob/`，几小时的拆书就没了，而且没有任何提示。
 *
 * 与另外两类的分工：
 *   母本  {@link uploadSource}     第三方原文，受版权约束，不参与分发
 *   书稿  {@link snapshotManuscript} 用户自己写的，持续变化，按时间快照
 *   模板  本文件                    拆/写的产出，**内容寻址、不可变**
 *
 * 因为 skill id 里带着内容修订号（`-<rev12>`），同 id 必定同内容——所以这里
 * 不做时间快照，也不覆盖：已经在就跳过。这与发布器的不可变语义是同一条规则。
 */
import { assertSafeRelativePath } from "../utils/chapter-file.js";
import {
  PutObjectCommand, HeadObjectCommand, ListObjectsV2Command, GetObjectCommand,
} from "@aws-sdk/client-s3";
import { getS3 } from "./source-store.js";

function bucket(): string {
  return process.env.SKOOB_S3_MANUSCRIPT_BUCKET?.trim()
    || process.env.SKOOB_S3_BUCKET?.trim()
    || "skoob-sources";
}

export interface SkillFile {
  /** 相对 `.skoob/skills/<id>/` 的路径，如 `novel-skill.json`。 */
  readonly path: string;
  readonly content: string;
}

export interface SkillArchiveResult {
  readonly prefix: string;
  readonly uploaded: number;
  /** 已经归档过、这次跳过的文件数。 */
  readonly skipped: number;
  readonly bytes: number;
}

/** 归档前缀：`skills/<skillId>/`。内容寻址，不带时间戳。 */
export function skillPrefix(skillId: string): string {
  return `skills/${skillId}/`;
}

async function exists(key: string): Promise<boolean> {
  const s3 = getS3();
  if (!s3) return false;
  try {
    await s3.send(new HeadObjectCommand({ Bucket: bucket(), Key: key }));
    return true;
  } catch {
    return false;
  }
}

/**
 * 归档一个技能/模板。对象存储没配就返回 null（不是错误——本地开发照常）。
 *
 * 已存在且内容相同的文件跳过：重复发布不会反复上传；内容不同则覆盖。
 */
export async function archiveSkill(input: {
  readonly skillId: string;
  readonly files: ReadonlyArray<SkillFile>;
}): Promise<SkillArchiveResult | null> {
  const s3 = getS3();
  if (!s3 || input.files.length === 0) return null;

  const prefix = skillPrefix(input.skillId);
  let uploaded = 0;
  let skipped = 0;
  let bytes = 0;

  for (const file of input.files) {
    const key = `${prefix}${file.path}`;
    // 同内容跳过；内容变了（如 skill 迁移成只存链接的 v3）就覆盖——归档是备份，不能比库里旧。
    if (await exists(key) && await readArchivedSkill(input.skillId, file.path) === file.content) {
      skipped += 1;
      continue;
    }
    await s3.send(new PutObjectCommand({
      Bucket: bucket(), Key: key, Body: file.content,
      ContentType: file.path.endsWith(".json") ? "application/json" : "text/markdown",
    }));
    uploaded += 1;
    bytes += Buffer.byteLength(file.content, "utf-8");
  }

  return { prefix, uploaded, skipped, bytes };
}

/**
 * 读归档里的一个文件。不存在返回 null。
 *
 * 归档要能被**读**，否则它只是个备份，本机仍是唯一查询源——那还是两个真相源。
 */
export async function readArchivedSkill(skillId: string, path: string): Promise<string | null> {
  const s3 = getS3();
  if (!s3) return null;
  assertSafeRelativePath(path, "技能文件路径");
  try {
    const res = await s3.send(new GetObjectCommand({
      Bucket: bucket(), Key: `${skillPrefix(skillId)}${path}`,
    }));
    return (await res.Body?.transformToString("utf-8")) ?? null;
  } catch {
    return null;
  }
}

/** 已归档的技能 id。用于「本地没有但存储里有」的恢复判断。 */
export async function listArchivedSkills(): Promise<ReadonlyArray<string>> {
  const s3 = getS3();
  if (!s3) return [];
  const ids: string[] = [];
  let token: string | undefined;
  do {
    const res = await s3.send(new ListObjectsV2Command({
      Bucket: bucket(), Prefix: "skills/", Delimiter: "/",
      ...(token ? { ContinuationToken: token } : {}),
    }));
    for (const p of res.CommonPrefixes ?? []) {
      const id = p.Prefix?.slice("skills/".length).replace(/\/$/, "");
      if (id) ids.push(id);
    }
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token);
  return ids;
}
