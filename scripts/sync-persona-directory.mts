/** 定向更新原画像目录与狗头军师绑定；--no-backup 按用户要求直接更新。 */
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import neo4j from "../packages/core/node_modules/neo4j-driver/lib/index.js";
import { queryStrict, closePool } from "../packages/core/dist/db/index.js";
import { saveTemplateResource, setTemplateResourceVisibility } from "../packages/studio/dist/api/template-resource-store.js";
import { templateResourceEvolution, TemplateResourceBundleSchema } from "../packages/studio/dist/api/template-resource-bundle.js";
import { templateResourceAssessmentProfile } from "../packages/studio/dist/api/template-resource-bundle.js";
import { personaAssessmentBasis, PERSONA_CAPABILITIES } from "../packages/engine-contracts/dist/index.js";
import { readGoutoujunshiPackage, installGoutoujunshiPackage } from "../packages/core/dist/index.js";
import { writePersonaAssessment } from "../packages/studio/dist/api/general-agent/persona-evolution.js";
import { requirePool } from "../packages/core/dist/db/index.js";

const methods = await queryStrict<{ id: string }>(
  "SELECT id::text FROM asset WHERE type='skill' AND slug='strategist-romance' AND creator_user_id IS NULL AND visibility='public' AND review_status='approved'", []);
assert.equal(methods.length, 1, "狗头军师方法须按唯一平台 ID 关联");
const methodId = methods[0]!.id;
const cards = await queryStrict<{ asset_id: string; slug: string; name: string; summary: string; kind: string }>(
  "SELECT asset_id::text,slug,name,summary,kind FROM agent_catalog WHERE asset_id IS NOT NULL", []);
const subscriptions = await queryStrict("SELECT * FROM user_asset_subscription WHERE source IN ('builtin','user') AND asset_id IN (SELECT id FROM asset WHERE type IN ('agent','setting') OR (type='skill' AND catalog_group='strategist'))", []);
let backup: string | undefined;
if (!process.argv.includes("--no-backup")) {
  const recoveryCards = await queryStrict("SELECT * FROM agent_catalog", []);
  const previousDog = await queryStrict("SELECT * FROM template_resource_revision WHERE owner_id='platform' AND source_id='strategist-romance-persona'", []);
  const previousMethod = await queryStrict("SELECT * FROM asset_content WHERE asset_id=$1 ORDER BY path", [methodId]);
  const previousVersions = await queryStrict("SELECT * FROM asset_version WHERE asset_id=$1 ORDER BY version", [methodId]);
  backup = resolve(process.env.SKOOB_PERSONA_BACKUP ?? `outputs/persona-directory-${Date.now()}.json`);
  await mkdir(resolve(backup, ".."), { recursive: true });
  await writeFile(backup, JSON.stringify({ cards: recoveryCards, subscriptions, previousDog, previousMethod, previousVersions }), { mode: 0o600, flag: "wx" });
}
console.log(JSON.stringify({ backup, cards: cards.length, obsoleteSubscriptions: subscriptions.length, methodId }));
if (process.argv.includes("--dry-run")) { await closePool(); process.exit(0); }
const pack = await readGoutoujunshiPackage();
await installGoutoujunshiPackage();
const [method] = await queryStrict<{ version: number }>("SELECT version FROM asset WHERE id=$1", [methodId]);

const driver = neo4j.driver(process.env.SKOOB_NEO4J_URI!, neo4j.auth.basic(process.env.SKOOB_NEO4J_USER ?? "neo4j", process.env.SKOOB_NEO4J_PASSWORD!));
try {
  const graph = {
    async executeRead<T>(cypher: string, params?: Record<string, unknown>): Promise<T[]> {
      const result = await driver.executeQuery(cypher, params ?? {}, { routing: "READ" });
      return result.records.map(record => record.toObject()) as T[];
    },
    async executeWrite(cypher: string, params?: Record<string, unknown>) { await driver.executeQuery(cypher, params ?? {}); },
  };
  const dog = TemplateResourceBundleSchema.parse({ schemaVersion: 1, type: "agent", sourceId: "strategist-romance-persona",
    name: "狗头军师", summary: "恋爱军师：分析关系与聊天材料，选择沟通策略，给出回复草稿与行动建议，并按反馈调整。", tags: ["专业顾问", "关系咨询"],
    applicability: "心动、暧昧、追求、约会、关系确认、多人选择、冲突、修复、退出、婚姻家庭及小说感情线。",
    source: { author: "shengjidaguai-china", url: "https://github.com/shengjidaguai-china/goutoujunshi-jev-chat", license: "MIT", upstreamVersion: "fcd71c6c4fb38254f9d4184b27a3fda0a5ebb8f9" },
    profile: { purpose: "advisor", persona: "温暖、清醒，站在用户一边，先接住情绪，再分清事实，最后给能执行的选择。", goal: "帮助用户兼顾情绪、安全、自尊、互惠、机会成本和长期信任，保留最终决定权。",
      behavior: "核对当前目标与说话人，按需选择知识资料，区分事实/推测/未知，比较策略与代价，给下一步和停止条件，依据反馈校准。",
      abilities: "完整关系咨询、情绪支持、聊天/截图/导出分析、主动或退出策略、自然回复草稿、五类可撤销关系档案。",
      boundaries: "不读心、不编造事实或成功率、不将操控当沟通，不自动发送；关系记忆首次同意后才启用。", skillAssetIds: [methodId] },
    content: "## 动机\n以用户的情绪稳定、安全、自尊、互惠与未来选择权为目标。\n\n## 性格与行为边界\n温暖清醒，观察可证事实，接受用户纠正，不把MBTI、性别或单次消息当结论。\n\n## 能力代价\n完整原版方法及44份知识/实用资料经绑定方法按需加载。材料分析保留说话人和证据，所有策略保留理由、代价及停止条件。可选关系档案需首次同意；未知就说明未知。\n\n## 声音样例\n先给你一条现在能用的回复，再说为什么这样回、什么信号值得继续、什么时候该停。\n\n## 协作机制\n按照当前目标选择1–3份资料，提出首选与备选，给可执行动作，根据新信息调整。作者讨论小说时继续使用已有感情线策略，不把现实档案写成小说事实。",
  });
  assert.equal(templateResourceEvolution(dog).stage, 1);
  const saved = await saveTemplateResource(dog, { ownerId: "platform", creatorName: "Skoob", official: true, graph });
  assert(saved.ok, JSON.stringify(saved));
  await setTemplateResourceVisibility(saved.resource.assetId, "public");
  for (const card of cards) {
    if (card.asset_id === saved.resource.assetId) continue;
    const files = await queryStrict<{ path: string; content: string }>(
      "SELECT path,content FROM asset_content WHERE asset_id=$1 AND path IN ('template-resource.json','ARCHETYPE.md','template.md','SETTING.md') ORDER BY path", [card.asset_id]);
    const bundleFile = files.find(file => file.path === "template-resource.json");
    const content = files.find(file => file.path === "ARCHETYPE.md" || file.path === "SETTING.md" || file.path === "template.md")?.content ?? "";
    const bundle = bundleFile ? TemplateResourceBundleSchema.parse(JSON.parse(bundleFile.content)) : TemplateResourceBundleSchema.parse({
      schemaVersion: 1, type: card.kind === "setting" ? "setting" : "agent", sourceId: card.slug,
      name: card.name, summary: card.summary, tags: [], content, applicability: "", source: {},
    });
    const evolution = templateResourceEvolution(bundle);
    await queryStrict("UPDATE agent_catalog SET evolution_stage=$2,skill_asset_ids=$3::jsonb WHERE asset_id=$1", [card.asset_id, evolution.stage, JSON.stringify(bundle.profile?.skillAssetIds ?? [])]);
  }
  const profile = templateResourceAssessmentProfile(dog);
  const stage = await writePersonaAssessment(requirePool(), { profile, kind: "role", table: "agent_catalog", id: saved.resource.assetId, name: dog.name, resourceVersion: saved.resource.version }, {
    basis: personaAssessmentBasis(profile), checks: Object.keys(PERSONA_CAPABILITIES) as Array<keyof typeof PERSONA_CAPABILITIES>,
    methodVersions: { [methodId]: method!.version }, evidenceRef: `platform-approved:original-goutoujunshi:${pack.packageHash}`, assessedAt: new Date().toISOString(),
  });
  assert.equal(stage.stage, 3);
  // 切换前保留旧运行时的在途读路径，切换后再清理关联。
  const deleted = process.argv.includes("--keep-subscriptions") ? [] : await queryStrict("DELETE FROM user_asset_subscription WHERE source IN ('builtin','user') AND asset_id IN (SELECT id FROM asset WHERE type IN ('agent','setting') OR (type='skill' AND catalog_group='strategist')) RETURNING asset_id", []);
  const [readback] = await queryStrict<{ name: string; kind: string; evolution_stage: number; skill_asset_ids: string[] }>(
    "SELECT name,kind,evolution_stage,skill_asset_ids FROM agent_catalog WHERE asset_id=$1", [saved.resource.assetId]);
  assert.equal(readback?.kind, "role"); assert.equal(readback?.evolution_stage, 3); assert.deepEqual(readback?.skill_asset_ids, [methodId]);
  console.log(JSON.stringify({ dogAssetId: saved.resource.assetId, methodId, stage: 3, packageHash: pack.packageHash, files: pack.files.length, updatedCards: cards.length, removedSubscriptions: deleted.length }));
} finally { await driver.close(); await closePool(); }
