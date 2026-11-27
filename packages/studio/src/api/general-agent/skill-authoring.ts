import { invalidateCatalogResponseCache } from "../catalog-response-cache.js";
import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";
import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { GeneralArtifactService, generalTextResult, validateSkillPackage, type GeneralCapability, type GeneralSkillPackageRef, type SkillPackageInput } from "@skoob/core";
import { GeneralAgentError, SkillLoader, type DatabasePool, type GeneralRunLease, type StoredGeneralArtifact } from "@skoob/core/db";
import { readTemplateResource, saveTemplateResource, type TemplateResourceGraph } from "../template-resource-store.js";
import { claimTemplateBounty } from "../template-bounty.js";
import { readAgentSkillAssetIds, SkillAssetIdsSchema } from "@skoob/engine-contracts";
type TemplateResourceType = "genre" | "agent" | "setting";

const AssetId = z.string().regex(/^[1-9][0-9]{0,18}$/).refine(value => /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n);
const Version = z.number().int().positive();
const Save = z.object({ trialId: z.string().regex(/^trial-[a-f0-9]{48}$/), packageHash: z.string().regex(/^[a-f0-9]{64}$/), assetId: AssetId.optional(), expectedVersion: Version.optional(), changelog: z.string().max(2000).default(""), agentUid: z.string().min(1).max(256).optional() }).strict()
  .refine(value => Boolean(value.assetId) === (value.expectedVersion !== undefined), "更新需要assetId和expectedVersion");
const Restore = z.object({ assetId: AssetId, expectedVersion: Version, restoreVersion: Version, changelog: z.string().max(2000).optional() }).strict();
type ReadPackage = (lease: GeneralRunLease, ref: GeneralSkillPackageRef) => Promise<SkillPackageInput>;
const definite = new Set(["SKILL_NOT_FOUND", "SKILL_NOT_PRIVATE", "SKILL_VERSION_CONFLICT", "SKILL_ID_CHANGED", "SKILL_ALREADY_EXISTS", "SKILL_VERSION_NOT_FOUND", "SKILL_INTEGRITY",
  "SKILL_TRIAL_NOT_FOUND", "SKILL_TRIAL_NOT_PASSED", "SKILL_TRIAL_MISMATCH", "SKILL_TRIAL_INTEGRITY", "SKILL_TRIAL_NOT_COMMITTED", "INVALID_SKILL_PACKAGE", "NOT_YOUR_AGENT", "SKILL_DISABLED"]);

/** User-owned package mutations publish fixed asset/version descriptors. The
 * database rechecks trial evidence inside the same transaction as the save. */
export class GeneralSkillAuthoringService {
  readonly skills: SkillLoader;
  readonly artifacts: GeneralArtifactService;
  constructor(readonly pool: DatabasePool, readonly root: string, readonly readPackage?: ReadPackage,
    /** 模板资源入库用的图谱端口（save_template 非草稿保存必传，与模板路由同源）。 */
    readonly graph?: () => Promise<TemplateResourceGraph>) {
    this.skills = new SkillLoader(pool); this.artifacts = new GeneralArtifactService(pool, root);
  }
  private async testedPackage(lease: GeneralRunLease, args: z.infer<typeof Save>) {
    if (!this.readPackage) throw new GeneralAgentError("SKILL_WORKSPACE_UNAVAILABLE", "无法读取试跑对应的工作区快照，未保存技能");
    const proof = await this.skills.verifiedTrial(lease.ownerId, lease.sessionId, args.trialId, args.packageHash);
    // Also verify the report bytes are still retrievable; ledger metadata alone
    // must not turn a missing/corrupt report into a saveable trial.
    const report = await this.artifacts.read(lease.ownerId, lease.sessionId, proof.report.id, proof.report.revision);
    let recorded: unknown;
    try { recorded = JSON.parse(Buffer.from(report.bytes).toString("utf8")); }
    catch { throw new GeneralAgentError("SKILL_TRIAL_INTEGRITY", "试跑报告内容不可解析，未保存技能", 409); }
    if (!isDeepStrictEqual(recorded, proof.evidence)) throw new GeneralAgentError("SKILL_TRIAL_INTEGRITY", "试跑报告与执行证据不一致，未保存技能", 409);
    const pack = validateSkillPackage(await this.readPackage(lease, proof.packageRef));
    if (!pack.valid) throw new GeneralAgentError("INVALID_SKILL_PACKAGE", "试跑对应的技能包已不可校验", 409);
    if (pack.packageHash !== proof.packageHash) throw new GeneralAgentError("SKILL_TRIAL_MISMATCH", "技能包与试跑hash不一致，请重新试跑", 409);
    return { proof, pack };
  }
  capabilities(lease: GeneralRunLease, input?: { creationStrategy?: string }): GeneralCapability[] {
    // save_template 只在通用模式（coding）开放：写书/剧场编排不该顺手改公开模板库。
    const codingMode = input?.creationStrategy === "coding";
    const saveTemplate = codingMode ? this.saveTemplateCapability(lease) : undefined;
    const staged = new Map<string, StoredGeneralArtifact[]>();
    const stage = async (callId: string, descriptor: { assetId: string; version: number; packageHash: string } & Record<string, unknown>) => {
      const artifact = await this.artifacts.stage(lease, callId, { kind: "skill", title: `${typeof descriptor.name === "string" ? descriptor.name : "私有技能"} · v${descriptor.version}`,
        filename: `skill-${descriptor.assetId}-v${descriptor.version}.json`, mimeType: "application/json", bytes: Buffer.from(JSON.stringify(descriptor, null, 2)), sourceRefs: [], metadata: descriptor });
      staged.set(callId, [artifact]);
      return generalTextResult({ status: "succeeded", ...descriptor, artifacts: [{ id: artifact.id, revision: artifact.revision, kind: artifact.kind, title: artifact.title }] });
    };
    const result: GeneralCapability[] = [{ available: true, effect: "private_write", replaySafe: true,
      preflight: async raw => { Restore.parse(raw); await this.artifacts.store.readRun(lease); }, artifacts: async callId => staged.get(callId) ?? [],
      tool: { name: "restore_skill_version", label: "恢复技能版本", description: "将自己的私有Skill某个完整历史版本恢复为新版本。需要assetId、当前expectedVersion和目标restoreVersion；保留历史、运行中固定版本和现有启用/停用状态。不会修改公开技能或重新试跑。",
        parameters: zodToJsonSchema(Restore, { $refStrategy: "none" }) as GeneralCapability["tool"]["parameters"],
        execute: async (callId, raw, signal) => {
          signal?.throwIfAborted(); const args = Restore.parse(raw);
          let restored;
          try { restored = await this.skills.restore(lease, callId, args); }
          catch (error) { if (error instanceof GeneralAgentError && definite.has(error.code)) return generalTextResult({ status: "failed", code: error.code, message: error.message }); throw error; }
          return stage(callId, { ...restored, restoredFromVersion: args.restoreVersion });
        },
      },
    }];
    if (saveTemplate) result.unshift(saveTemplate);
    if (this.readPackage) result.unshift({ available: true, effect: "private_write", replaySafe: true,
      preflight: async raw => { await this.artifacts.store.readRun(lease); const args = Save.parse(raw); if (args.agentUid) await this.skills.assertAgentWriteable(lease.ownerId, args.agentUid); await this.testedPackage(lease, args); }, artifacts: async callId => staged.get(callId) ?? [],
      tool: { name: "save_skill", label: "保存私有技能", description: "保存同一会话中已实际试跑并回传报告的固定Skill包。传test_skill返回的trialId和packageHash；新建默认私有并启用，更新须明确assetId和expectedVersion，保留已有停用状态。用户明确要求关联智能体时传真实agentUid，按权限关联数字技能资产ID；省略则只归当前用户，不猜智能体。保存的是试跑对应版本，修改后的包必须重新试跑；样例断言通过不代表通用质量已验证。",
        parameters: zodToJsonSchema(Save, { $refStrategy: "none" }) as GeneralCapability["tool"]["parameters"],
        execute: async (callId, raw, signal) => {
          signal?.throwIfAborted(); const args = Save.parse(raw); let saved; let proof; let name: string;
          try {
            const tested = await this.testedPackage(lease, args); proof = tested.proof; name = tested.pack.manifest!.name;
            saved = await this.skills.save(lease, callId, { files: tested.pack.files, trialId: args.trialId, assetId: args.assetId, expectedVersion: args.expectedVersion, changelog: args.changelog, agentUid: args.agentUid });
          } catch (error) { if (error instanceof GeneralAgentError && definite.has(error.code)) return generalTextResult({ status: "failed", code: error.code, message: error.message }); throw error; }
          return stage(callId, { ...saved, ...(args.agentUid ? { agentUid: args.agentUid } : {}), name, trialId: proof.trialId, evidenceHash: proof.evidenceHash, packageRef: proof.packageRef, quality: "not_scored" });
        },
      },
    });
    return result;
  }

  /**
   * save_template —— 智能体把起草好的分身/流派模板正式入库（老板 2026-10-09 定案）：
   * 前期免审直接公开上架、所有人可见；审核机制（状态与回执字段）保留不拆，
   * 评判标准定了之后在这里把直通切成待审。创建人一律绑定为当前会话用户。
   */
  private saveTemplateCapability(lease: GeneralRunLease): GeneralCapability {
    const SaveTemplate = z.object({
      kind: z.enum(["persona", "setting", "genre"]),
      name: z.string().min(1).max(60),
      summary: z.string().min(1).max(300),
      content: z.string().min(1),
      applicability: z.string().min(1).max(500),
      tags: z.array(z.string().min(1).max(24)).max(8).optional(),
      /** 更新本人模板时使用；平台征稿通过 bountyAssetId 另存用户成稿。 */
      assetId: AssetId.optional(),
      bountyAssetId: AssetId.optional(),
      profile: z.record(z.unknown()).optional(),
      skillAssetIds: SkillAssetIdsSchema.optional(),
    }).strict();
    return { available: true, effect: "private_write", replaySafe: true,
      preflight: async raw => { SaveTemplate.parse(raw); await this.artifacts.store.readRun(lease); }, artifacts: () => Promise.resolve([]),
      tool: { name: "save_template", label: "入库模板",
        description: "把经用户确认定稿的分身/流派模板入库并公开上架（前期免审直通）；创建人绑定当前用户。填齐名称/简介/正文/适用范围；流派征稿保留任务名称，平台自动匹配奖赏，也可传bountyAssetId。征稿另存用户成稿，不要将平台任务ID传作assetId。",
        parameters: zodToJsonSchema(SaveTemplate, { $refStrategy: "none" }) as GeneralCapability["tool"]["parameters"],
        execute: async (callId, raw, signal) => {
          signal?.throwIfAborted();
          const args = SaveTemplate.parse(raw);
          const type: TemplateResourceType = args.kind === "persona" ? "agent" : args.kind;
          const existing = args.assetId ? await readTemplateResource(args.assetId, lease.ownerId) : undefined;
          if (args.assetId && (!existing || existing.ownerId !== lease.ownerId || existing.type !== type))
            throw new GeneralAgentError("RESOURCE_NOT_FOUND", "模板不存在或不可修改", 404);
          const profile = existing?.bundle.profile || args.profile || args.skillAssetIds !== undefined
            ? { ...existing?.bundle.profile, ...args.profile, ...(args.skillAssetIds !== undefined ? { skillAssetIds: args.skillAssetIds } : {}) } : undefined;
          await this.skills.validateSkillAssetIds(lease.ownerId, readAgentSkillAssetIds(profile), true);
          const shellId = args.bountyAssetId ?? (await this.pool.query<{ id: string }>("SELECT id::text FROM asset WHERE type=$1 AND title=$2 AND creator_user_id='platform'", [type, args.name])).rows[0]?.id;
          const task = shellId ? (await this.pool.query<{ type: string }>("SELECT type FROM template_bounty WHERE asset_id=$1", [shellId])).rows[0] : undefined;
          const bountyAssetId = task ? shellId : undefined;
          if (args.bountyAssetId || bountyAssetId) {
            const shell = (await this.pool.query<{ title: string }>("SELECT title FROM asset WHERE id=$1", [shellId])).rows[0];
            if (task?.type !== type || shell?.title !== args.name || args.assetId)
              throw new GeneralAgentError("INVALID_BOUNTY", "请按征稿任务的名称和类型定稿，保留任务ID。", 409);
          }
          const result = await saveTemplateResource({
            schemaVersion: 1, type, sourceId: existing?.bundle.sourceId ?? (bountyAssetId ? `bounty:${bountyAssetId}` : `agent-${randomUUID()}`), name: args.name, summary: args.summary,
            tags: args.tags ?? [], content: args.content, applicability: args.applicability, source: {},
            ...(profile ? { profile } : {}),
          }, { ownerId: lease.ownerId, creatorName: `智能体协助 · 用户${lease.ownerId}`, official: false,
            draft: false, assetId: args.assetId, graph: this.graph });
          if (!result.ok) throw new GeneralAgentError(result.code, result.message, result.status);
          const resource = result.resource;
          if (!resource.assetId) throw new GeneralAgentError("TEMPLATE_ASSET_MISSING", "模板已保存但缺少资产锚点，请联系平台核查", 500);
          // 前期免审直上架（老板定案）：机制字段照写，审核策略记录进回执，事后可追溯。
          await this.pool.query("UPDATE asset SET visibility='public', review_status='approved', review_reason=NULL WHERE id=$1", [resource.assetId]);
          const audit = JSON.stringify({ autoPublished: "coding 策略前期免审直上架", contributedBy: lease.ownerId, version: resource.version, at: new Date().toISOString() });
          if (type === "genre") {
            await this.pool.query(`INSERT INTO genre_catalog (slug, name, description, tags, position, status, contributed_by, asset_id, graph_id)
              SELECT a.slug, a.title, a.summary, COALESCE(a.tags,'{}'), (SELECT count(*) FROM genre_catalog) + 1, 'active', $2, a.id, a.graph_id
                FROM asset a WHERE a.id=$1
              ON CONFLICT (slug) DO UPDATE SET description=EXCLUDED.description, tags=EXCLUDED.tags,
                status='active', contributed_by=EXCLUDED.contributed_by, asset_id=EXCLUDED.asset_id, updated_at=now()`, [resource.assetId, lease.ownerId]);
          } else {
            await this.pool.query(`INSERT INTO agent_catalog (slug, name, kind, category_slug, summary, tags, status, bounty_amount, contributed_by, audit_report, asset_id, graph_id)
              SELECT a.slug, a.title, $4, a.category_slug,
                a.summary, COALESCE(a.tags,'{}'), 'ready', 0, $2, $3::jsonb, a.id, a.graph_id
                FROM asset a WHERE a.id=$1
              ON CONFLICT (slug) DO UPDATE SET name=EXCLUDED.name, kind=EXCLUDED.kind, summary=EXCLUDED.summary, tags=EXCLUDED.tags,
                status='ready', contributed_by=EXCLUDED.contributed_by, audit_report=EXCLUDED.audit_report,
                asset_id=EXCLUDED.asset_id, updated_at=now()`, [resource.assetId, lease.ownerId, audit, type === "agent" ? "role" : "setting"]);
          }
          invalidateCatalogResponseCache();
          const bounty = bountyAssetId ? await claimTemplateBounty(bountyAssetId, resource.assetId, lease.ownerId) : undefined;
          invalidateCatalogResponseCache();
          return generalTextResult({ status: "succeeded", assetId: resource.assetId, slug: resource.slug, bounty,
            version: resource.version, name: resource.name, visibility: "public",
            message: "已公开上架，所有用户可见可用；创建人已绑定。" });
        },
      },
    };
  }
}
