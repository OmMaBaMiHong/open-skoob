/**
 * 拆书落库 —— 资产记录（Postgres）+ 母本（对象存储）。
 *
 * 拆完一本书，三处各存各的：
 *   Neo4j      知识本体（Entity / Setting / Volume，写书拆书同一套结构）
 *   Postgres   业务事实（谁拆的、公开与否、被用了多少次、该结算多少）
 *   S3         母本原文（溯源链 `智能体 → evidenceRef → 原文片段` 的最后一跳）
 *
 * 两处外部存储都可能没配（本地开发常态），一律安全降级：
 * **拆书已经成功了，账本和母本可以补，不能反过来让拆书失败。**
 */
import { registerAsset, isAssetRegistryEnabled } from "@skoob/core/db";
import { uploadSource, isSourceStoreEnabled, type SourceChapter } from "@skoob/core/db";
import { markDeconstruction, isCatalogEnabled, readCapabilityFile } from "@skoob/core/db";
import { analysisBookPrefix, readAnalysisFile, listObjectKeys } from "@skoob/core/db";

interface NovelSkillRecord {
  readonly id?: string;
  readonly name?: string;
  readonly sourceBookId?: string;
  readonly sourceRevision?: string;
  readonly license?: string;
  readonly description?: string;
}

/**
 * 按 slug 找这本书已发布的统一 skill id。
 *
 * 复用母本服务的按索引直查（先查 tianwang_source / book 的 locator，未登记时再按前缀索引兜底），
 * 严禁扫描全库 novel-skill.json。
 */
export async function findPublishedSkillId(_root: string, slug: string): Promise<string | null> {
  const { resolveNovelSourceSkillId } = await import("./novel-source-service.js");
  return resolveNovelSourceSkillId(slug);
}

/** 读拆书产物。找不到就返回 null——不是所有 Skill 都是拆书产的。 */
async function readNovelSkill(_root: string, skillId: string): Promise<NovelSkillRecord | null> {
  try {
    const raw = await readCapabilityFile(skillId, "novel-skill.json");
    if (!raw) return null;
    const parsed = JSON.parse(raw) as NovelSkillRecord;
    return parsed?.sourceBookId ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 收集母本章节 —— 从对象存储读，不是从磁盘。
 *
 * 拆书流水线把归一化后的逐章正文写在
 * `tianwang/sources/<sourceId>/analysis-book/chapters/`（putAnalysisFile），
 * 本地磁盘上**没有**这份东西。原来这里按 `join(root, bookPath)` 扫本地目录，
 * 扫到的永远是空——于是母本 0 章、blobKey 为空，
 * 「智能体 → evidenceRef → 原文片段」的最后一跳直接断掉，
 * 而日志只会说「母本 0 章，未入库」，看不出是找错了地方。
 */
async function collectChapters(sourceId: string): Promise<SourceChapter[]> {
  const prefix = `${analysisBookPrefix(sourceId)}chapters/`;
  const keys = await listObjectKeys(prefix).catch(() => []);
  const names = keys
    .map((o) => o.key.slice(prefix.length))
    .filter((n) => n.endsWith(".md") && !n.includes("/"))
    .sort();
  const chapters: SourceChapter[] = [];
  for (const name of names) {
    const content = await readAnalysisFile(sourceId, `chapters/${name}`).catch(() => null);
    if (content !== null) chapters.push({ path: `chapters/${name}`, content });
  }
  return chapters;
}

export interface DeconstructionRecordResult {
  readonly assetId: string | null;
  readonly blobKey: string | null;
  readonly chapters: number;
  /** 专家团规模：这本书拆出多少个智能体。 */
  readonly agentCount: number;
  // ── 下面这些是**验收师的分母**：期望值从这里来，实际值由验收师回读得到。 ──
  readonly slug: string;
  readonly graphId: string;
  readonly sourceRevision: string;
  /** 索引里的章数（图谱里应有同样多的 Chapter 节点）。 */
  readonly indexChapters: number;
  readonly indexVolumes: number;
  /** 索引是否真的识别到卷；false 表示退化成了单卷（软告警，不拦路）。 */
  readonly volumesDeclared: boolean;
  /** 应落成 Entity 节点的实体数。 */
  readonly extractedEntities: number;
  /** 当前实体范围内应有档案的数量，包含本地事实档案。 */
  readonly expectedProfiles: number;
}

/**
 * 登记一次拆书。
 *
 * 顺序有讲究：**先传母本再登记资产**，这样 `blob_key` 一写就是有效的。
 * 反过来的话，母本上传失败会留下一条指向不存在对象的记录。
 */
export async function persistDeconstructionRecord(
  root: string,
  skill: { readonly id: string; readonly name?: string; readonly title?: string },
  /** 数专家团规模用（成员在图谱里，库里只存计数供列表展示）。 */
  countAgents?: (graphId: string) => Promise<number>,
): Promise<DeconstructionRecordResult> {
  const empty: DeconstructionRecordResult = {
    assetId: null, blobKey: null, chapters: 0, agentCount: 0,
    slug: "", graphId: "", sourceRevision: "",
    indexChapters: 0, indexVolumes: 0, volumesDeclared: false,
    extractedEntities: 0, expectedProfiles: 0,
  };
  if (!isAssetRegistryEnabled() && !isSourceStoreEnabled()) return empty;

  const record = await readNovelSkill(root, skill.id);
  if (!record?.sourceBookId) return empty;

  const slug = record.sourceBookId;
  const title = skill.title || record.name?.replace(/\s*Skill\s*$/i, "") || slug;
  // 空串不是合法 revision（会在对象存储拼出 slug// 双斜杠非法键），一律落到 "unknown"。
  const revision = record.sourceRevision || "unknown";

  // ── 1. 母本入库 ──
  let blobKey: string | null = null;
  let chapterCount = 0;
  if (isSourceStoreEnabled()) {
    /*
     * 证据副本按 revision 钉死：analysis-book 会被下一次拆书覆盖，
     * 而已经发出去的 evidenceRef 必须一直指向当时那一版原文。
     */
    const chapters = await collectChapters(slug);
    if (chapters.length > 0) {
      const up = await uploadSource({ slug, sourceRevision: revision, chapters }).catch(() => null);
      blobKey = up?.blobKey ?? null;
      chapterCount = up?.chapters ?? 0;
    }
  }

  /**
   * 2. 数专家团。
   *
   * 「一本书 = 一支专家团」的兑现要能被看见：列表上写「已拆解 · 22 位专家」
   * 比只写「已拆解」有说服力。成员留在图谱（按 graphId 查），这里只存计数。
   */
  const agentCount = countAgents ? await countAgents(slug).catch(() => 0) : 0;

  // ── 3. 资产登记 ──
  // visibility 保持 private：拆完是自己的，要不要公开是**用户的下一步动作**，
  // 不能因为拆了就自动挂到公共库上（版权与意愿都不该替用户决定）。
  let assetId: string | null = null;
  if (isAssetRegistryEnabled()) {
    const asset = await registerAsset({
      type: "book",
      slug,
      title,
      visibility: "private",
      // tags 不放 license：版权枚举不是分类，塞进去会被书目卡当标签透传给用户
      // （研究用旧值 research-only/licensed 就这么漏到卡面上的）。题材标签由
      // 拆书转 ready 时落库（persistDeconstructionGenreTags），那才是拆得出来的。
      preserveVisibility: true,
      // graphId 就是拆书时 upsertBook 用的那个（= sourceBookId），
      // 它是「从书目走到专家团 / 资产 / 卷」的唯一钥匙，不能填错。
      graphId: slug,
      ...(blobKey ? { blobKey } : {}),
      summary: record.description ?? "",
    }).catch(() => null);
    assetId = asset?.id ?? null;
  }

  /**
   * 回写资产关联仍属于进行中；只有全书与资产验收后的 completeDeconstruction
   * 可以签发完成状态，登记到一份 Skill 不代表整本书已拆完。
   */
  if (isCatalogEnabled()) {
    await markDeconstruction({
      slug,
      status: "in_progress",
      ...(assetId ? { assetId } : {}),
      // 四样关联一次写全：图谱 / 母本 / 专家团规模。
      // 少任何一个，这本书在书目里就是个孤岛，「使用」也就无从谈起。
      graphId: slug,
      ...(blobKey ? { sourceBlobKey: blobKey } : {}),
      agentCount,
    }).catch(() => undefined);
  }

  /**
   * 验收分母：索引给章数/卷数，图谱给应有的实体与档案数。
   *
   * 都从**产物**读，不从内存变量拿——内存里的数字是"我以为写了多少"，
   * 产物里的才是"实际产出了多少"。
   */
  const shape = await readOutputShape(slug, agentCount);

  console.log(
    `[tianwang] 拆书登记：${title}（asset=${assetId ?? "跳过"}, 专家团=${agentCount} 位, 母本=${chapterCount} 章${blobKey ? "" : "，未入库"}）`,
  );
  return {
    assetId, blobKey, chapters: chapterCount, agentCount,
    slug, graphId: slug, sourceRevision: revision,
    ...shape,
  };
}

/** 读索引拿章数/卷数；应有的实体与档案数就是图谱里的专家团规模（skill 只是入口，不存成员）。 */
async function readOutputShape(slug: string, agentCount: number): Promise<{
  indexChapters: number; indexVolumes: number; volumesDeclared: boolean;
  extractedEntities: number; expectedProfiles: number;
}> {
  let indexChapters = 0;
  let indexVolumes = 0;
  let volumesDeclared = false;
  // 索引跟章节放在一起（analysis-book），一样在对象存储里，不在磁盘上。
  {
    const raw = await readAnalysisFile(slug, "story/index/tianwang-index.v2.json").catch(() => null);
    try {
      if (!raw) throw new Error("no index");
      const index = JSON.parse(raw) as { chapters?: unknown[]; volumes?: unknown[] };
      indexChapters = Array.isArray(index.chapters) ? index.chapters.length : 0;
      volumesDeclared = Array.isArray(index.volumes) && index.volumes.length > 0;
      // 没有显式卷时按单卷处理——与 tianwangDeconstructionVolumes 的退化一致，
      // 但这里把"是不是退化来的"如实记下来（volumesDeclared）。
      indexVolumes = volumesDeclared ? (index.volumes as unknown[]).length : (indexChapters > 0 ? 1 : 0);
    } catch {
      // 索引读不到就按 0 走：验收会因此判不通过，比拿个假分母算通过强。
    }
  }

  return { indexChapters, indexVolumes, volumesDeclared, extractedEntities: agentCount, expectedProfiles: agentCount };
}
