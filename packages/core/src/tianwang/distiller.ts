import { createHash } from "node:crypto";
import { z } from "zod";

export const NovelTemplateStageSchema = z.enum([
  "worldview",
  "outline",
  "character",
  "chapter_plan",
  "chapter_write",
]);
export type NovelTemplateStage = z.infer<typeof NovelTemplateStageSchema>;

export interface TianwangSkillPublication {
  /** 库里的 asset id；发布失败（库不可用）时为 null。 */
  readonly assetId: string | null;
  /** 技能 id（= asset.slug），调用方按它回读内容。 */
  readonly skillId: string;
  /** SKILL.md 的 sha256：不可变校验就靠它。 */
  readonly digest: string;
}

export interface TianwangSkillFile {
  readonly name: string;
  readonly content: string;
}

/**
 * 统一 skill 发布：把 SKILL.md(+novel-skill.json)以**不可变**方式写进库
 * （asset + asset_content）。写书 / 拆书生成的统一 skill 都走这里，单一实现。
 *
 * ── 不可变是什么意思 ──
 *
 * skill id 里带内容修订号，所以「同 id 不同内容」只可能是出了错：
 * 重复发布同一份内容是幂等的（直接返回），内容对不上则抛冲突而不是覆盖——
 * 覆盖会让已经发出去的 evidenceRef 指向一份和当初不一样的原文。
 *
 * 原来这套东西写 `.skoob/skills/<id>/`，用 mkdir + rename 做原子发布。
 * 目录没了，不可变语义搬到库里：先读回比对，再写。
 */
export class TianwangSkillPublisher {
  private readonly creatorUserId: string | null;
  private readonly visibility: "private" | "unlisted" | "public" | undefined;

  constructor(options: {
    readonly projectRoot?: string;
    readonly creatorUserId?: string | null;
    /** 作者自己写完的书默认私有；拆书母本沿用平台默认（公开，可二创）。 */
    readonly visibility?: "private" | "unlisted" | "public";
  } = {}) {
    this.creatorUserId = options.creatorUserId ?? null;
    this.visibility = options.visibility;
  }

  async unpublish(id: string): Promise<void> {
    assertSafeSkillId(id);
    const { listCapabilities, deleteCapability } = await import("../db/capability-store.js");
    const existing = (await listCapabilities({ type: "skill" })).find((cap) => cap.id === id);
    if (existing) await deleteCapability(existing.assetId);
  }

  async publishFiles(
    id: string,
    files: ReadonlyArray<TianwangSkillFile>,
  ): Promise<TianwangSkillPublication> {
    assertSafeSkillId(id);
    if (files.length === 0 || !files.some((file) => file.name === "SKILL.md")) {
      throw new Error("Tianwang Skill publication requires SKILL.md.");
    }
    const names = new Set<string>();
    for (const file of files) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(file.name) || names.has(file.name)) {
        throw new Error(`Tianwang Skill publication has an unsafe or duplicate file: ${file.name}.`);
      }
      names.add(file.name);
    }
    const manifest = files.find((file) => file.name === "SKILL.md")!;
    const digest = createHash("sha256").update(manifest.content).digest("hex");

    const { upsertCapability, readCapabilityFilesBySlug } = await import("../db/capability-store.js");

    // 已经发过就先比对：不一致是事故，抛；一致则往下走，upsert 是幂等的。
    const existing = await readCapabilityFilesBySlug(id);
    for (const file of files) {
      if (existing.length === 0) break;
      const stored = existing.find((f) => f.path === file.name)?.content;
      if (stored === undefined || sha256Of(stored) !== sha256Of(file.content)) {
        throw new Error(`Tianwang immutable Skill conflict for ${id}.`);
      }
    }

    const assetId = await upsertCapability({
      type: "skill",
      id,
      title: titleOf(manifest.content) ?? id,
      creatorUserId: this.creatorUserId,
      ...(this.visibility ? { visibility: this.visibility } : {}),
      files: files.map((file) => ({ path: file.name, content: file.content })),
    });
    return { assetId, skillId: id, digest };
  }
}

function assertSafeSkillId(id: string): void {
  if (!/^[a-z0-9][a-z0-9._-]*$/u.test(id)) {
    throw new Error(`Tianwang Skill id is not a safe immutable directory name: ${id}.`);
  }
}

function sha256Of(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** 从 SKILL.md 的 frontmatter 里取 name 当标题，取不到就让调用方用 id 兜底。 */
function titleOf(manifest: string): string | null {
  const m = /^---\n([\s\S]*?)\n---/u.exec(manifest);
  const line = m?.[1]?.split("\n").find((l) => l.trimStart().startsWith("name:"));
  const value = line?.slice(line.indexOf(":") + 1).trim().replace(/^["']|["']$/gu, "");
  return value ? value : null;
}
