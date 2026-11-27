import { parseSkillPackageManifest } from "./skill-package.js";
import {
  type CapabilitySkillManifest,
} from "./types.js";

export interface ExternalSkillDiagnostic {
  readonly path: string;
  readonly message: string;
}

export interface LoadExternalCapabilitySkillsResult {
  readonly skills: ReadonlyArray<CapabilitySkillManifest>;
  readonly diagnostics: ReadonlyArray<ExternalSkillDiagnostic>;
  readonly loadSkill?: (skill: CapabilitySkillManifest) => Promise<CapabilitySkillManifest>;
}

/**
 * 装当前这个人能用的技能。
 *
 * ── 从目录改成从库 ──
 *
 * 原来扫三处目录：`<projectRoot>/.skoob/skills`、`~/.skoob/skills`、
 * 还有 `SKOOB_SKILL_DIRS` 指到的地方。单机工具时代这没问题；做成平台之后
 * 它是个后门——**谁登录都能拿到磁盘上的全部技能**，订阅关系形同虚设。
 *
 * 现在技能存 `asset`（type='skill'）+ `asset_content`，谁能用由
 * `user_asset_subscription` 决定。没有身份就是空清单：技能是订阅出来的，
 * 不是默认人人都有。
 *
 * db 子路径是动态 import 的：pg 驱动不该因为「装个技能清单」就被拉进
 * 每一个引擎进程。库不可用时返回空清单加一条诊断，不抛——技能装不上
 * 是能力受限，不该让整条会话起不来。
 */
export async function loadConfiguredCapabilitySkills(selectedAssetIds: readonly string[] = [], selectedVersions: Readonly<Record<string, number>> = {}): Promise<LoadExternalCapabilitySkillsResult> {
  const { currentUserId } = await import("../llm/credential-port.js");
  const userId = currentUserId();
  if (!userId) return { skills: [], diagnostics: [] };

  const skills: CapabilitySkillManifest[] = [];
  const diagnostics: ExternalSkillDiagnostic[] = [];
  try {
    const { SkillLoader } = await import("../db/skill-loader.js");
    const { requirePool } = await import("../db/pool.js");
    const store = new SkillLoader(requirePool());
    for (const cap of (await store.catalog(userId)).filter(cap => cap.enabled !== false)) skills.push({ triggers: [], sessionKinds: [], promptPacks: [], toolHints: [], contextNeeds: [], ...cap.declaration,
      id: cap.id, name: cap.title, description: cap.description || cap.title,
      whenToUse: cap.declaration?.whenToUse ?? (cap.description || cap.title), catalogGroup: cap.catalogGroup,
      creationDomains: cap.creationDomains, applicationScenes: cap.applicationScenes, outputModalities: cap.outputModalities, presentation: cap.presentation,
      source: "db", assetId: cap.assetId, version: cap.version,
      body: "" });
    // Explicit selection is separate from installation: add only these exact
    // authorized assets, never the whole public marketplace or a subscription.
    for (const assetId of new Set(selectedAssetIds)) {
      const index = skills.findIndex(skill => skill.assetId === assetId);
      if (index >= 0 && (selectedVersions[assetId] === undefined || selectedVersions[assetId] === skills[index]?.version)) continue;
      try {
        const selected = await store.describe(userId, assetId, selectedVersions[assetId], { selected: true });
        const declaration: CapabilitySkillManifest = { ...selected.manifest, source: "db", assetId: selected.assetId, version: selected.version, body: "" };
        if (index >= 0) skills[index] = declaration; else skills.push(declaration);
      } catch (error) {
        diagnostics.push({ path: `db:asset:${assetId}`, message: error instanceof Error ? error.message : String(error) });
      }
    }
    return { skills, diagnostics, loadSkill: async skill => {
      if (!skill.assetId) return skill;
      const loaded = await store.loadInstructions(userId, skill.assetId, skill.version);
      return { ...loaded.manifest, catalogGroup: skill.catalogGroup,
        source: "db", assetId: loaded.assetId, version: loaded.version, packageHash: loaded.packageHash,
        resources: loaded.resources };
    } };
  } catch (error) {
    diagnostics.push({
      path: "db:asset_content",
      message: error instanceof Error ? error.message : String(error),
    });
  }

  return { skills, diagnostics };
}

/**
 * SKILL.md 的正文 → 技能清单。
 *
 * 技能正文来自数据库（asset_content，见迁移 031）。解析逻辑只认字符串，
 * 不被「从哪读」绑住——外部导入将来若回来，格式要求走的还是这一份。
 *
 * @param source 标 external 还是 db —— 诊断信息里要能看出这份技能哪来的。
 */
export function parseSkillManifest(
  raw: string,
  source: "external" | "db" = "external",
): CapabilitySkillManifest {
  return parseSkillPackageManifest(raw, source);
}
