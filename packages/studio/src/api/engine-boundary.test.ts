import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import ts from "typescript";

/**
 * 架构边界测试(开源改造 Phase 1):
 *
 * UI/编排层(packages/studio, packages/core)不得 import 三大引擎的
 * 实现细节,只允许依赖 @skoob/engine-contracts 的端口。这样同一份
 * 客户端代码插上 Local/Remote adapter 即可切换 免费版/付费版,
 * 也是未来拆分公开仓 skoob-harness 的机械判据。
 */

const repoRoot = join(import.meta.dirname, "../../../..");

/** 旧装配点按计划逐个迁出；新能力只能在下面逐符号审计的 integration seams 中登记。 */
const ALLOWED: ReadonlyArray<{ file: string; imports: ReadonlyArray<string> }> = [
  // ── studio api 装配层(Local adapter 宿主)────────────────────────
  { file: "packages/studio/src/api/tianwang-runtime.ts", imports: ["@skoob/tianwang", "@skoob/core"] },
  { file: "packages/studio/src/api/tianwang-worker.ts", imports: ["@skoob/core"] },
  { file: "packages/studio/src/api/tianwang-index-workflow.ts", imports: ["@skoob/tianwang"] },
  { file: "packages/studio/src/api/tianmo-runtime.ts", imports: ["@skoob/tianmo"] },
  { file: "packages/studio/src/api/hotboard-runtime.ts", imports: ["@skoob/tianmo"] },
  // 模型评测报告路由：消费 tianmo 引擎的 benchmark.soloent.ai 采集源。
  { file: "packages/studio/src/api/tianmo-model-eval-routes.ts", imports: ["@skoob/tianmo"] },
  { file: "packages/studio/src/api/tianyan-routes.ts", imports: ["@skoob/tianyan"] },
  // 仿真智能体模板路由：列表元数据直查 tianyan 引擎的 queryAgentTemplates（0b9397da）。
  { file: "packages/studio/src/api/agent-template-routes.ts", imports: ["@skoob/tianyan"] },
  { file: "packages/studio/src/api/tianyan-config-files.ts", imports: ["@skoob/tianyan/config"] },
  { file: "packages/studio/src/api/engine-routes.ts", imports: ["@skoob/tianmo", "@skoob/tianyan"] },
  { file: "packages/studio/src/api/server.ts", imports: ["@skoob/tianmo", "@skoob/tianwang", "@skoob/tianyan"] },
  // 平台级仿真配置：读写 tianyan 进程内的算法配置层（书级之下、默认值之上）。
  { file: "packages/studio/src/api/simulation-settings.ts", imports: ["@skoob/tianyan"] },
  { file: "packages/studio/src/api/creation-loop-routes.ts", imports: ["@skoob/tianwang"] },
  { file: "packages/studio/src/api/studio-llm-gateway.ts", imports: ["@skoob/tianyan"] },
  { file: "packages/studio/src/api/tianwang-library.ts", imports: ["@skoob/tianyan"] },
  { file: "packages/studio/src/api/engine-local-adapters.ts", imports: ["@skoob/tianwang", "@skoob/core", "@skoob/tianmo"] },
  { file: "packages/studio/src/api/engine-cloud-api.ts", imports: ["@skoob/engine-contracts"] },
  { file: "packages/studio/src/data/tianwang-catalog.ts", imports: ["@skoob/tianwang"] },

  // ── core 引擎消费点(仅剩值引用:Schema/Store/工具函数;类型已迁
  //    @skoob/engine-contracts)─────────────────────────────────────
  { file: "packages/core/src/tianwang/deconstructor.ts", imports: ["@skoob/tianwang"] },
  // 索引绑定：从老 workflow.ts 抽出的证据链锚点，读 NovelIndexStore 是它存在的意义。
  { file: "packages/core/src/tianwang/index-binding.ts", imports: ["@skoob/tianwang"] },
  { file: "packages/core/src/tianwang/novel-skill-tools.ts", imports: ["@skoob/tianwang"] },
  { file: "packages/core/src/tianwang/novel-skill.ts", imports: ["@skoob/tianwang"] },
  { file: "packages/core/src/tianwang/template.ts", imports: ["@skoob/tianwang"] },
  { file: "packages/core/src/tianwang/validator.ts", imports: ["@skoob/tianwang"] },
  { file: "packages/core/src/tianwang/workflow.ts", imports: ["@skoob/tianwang"] },
  { file: "packages/core/src/__tests__/tianwang-index-fixture.ts", imports: ["@skoob/tianwang"] },

  // ── UI 页面(静态展示数据,待改走 API)──────────────────────────
  { file: "packages/studio/src/components/chat/AgentProfilesGrid.tsx", imports: ["@skoob/tianyan/config"] },
  { file: "packages/studio/src/pages/ChatPage.tsx", imports: ["@skoob/tianyan/config"] },
  { file: "packages/studio/src/pages/TianwangPage.tsx", imports: ["@skoob/tianyan/config"] },
  { file: "packages/studio/src/pages/TianyanPage.tsx", imports: ["@skoob/tianwang/data", "@skoob/tianyan/config"] },
];

// Already shipped platform adapters added after the August inventory. These are
// exact file/package/symbol grants, not directory-wide engine access. Pure memory
// and index IO ports belong to engine-contracts and are not granted here.
const INTEGRATIONS = [
  // Collection/scan adapters classify snapshots using the engine's source registry.
  { file: "packages/studio/src/api/tianmo-hotboard-persistence.ts", pkg: "@skoob/tianmo", symbols: ["getHotboardSource"] },
  { file: "packages/studio/src/api/tianmo-scan-routes.ts", pkg: "@skoob/tianmo", symbols: ["getHotboardSource"] },
  // Original chapter reads deliberately reuse index path and revision validation.
  { file: "packages/studio/src/api/deconstruction-original.ts", pkg: "@skoob/tianwang", symbols: ["TianwangNovelIndexStore"] },
  // September adaptation integration: engine computes; Studio authorizes/persists.
  { file: "packages/studio/src/api/tianmo-adaptation-routes.ts", pkg: "@skoob/tianmo", symbols: ["ADAPTATION_WEIGHTS", "evidenceHash"] },
  { file: "packages/studio/src/api/tianmo-adaptation.ts", pkg: "@skoob/tianmo", symbols: ["ADAPTATION_POLICY_VERSION", "buildAdaptationEvidence", "evidenceHash", "runAdaptationPipeline", "restoreMemberReviewedPlan", "AdaptationMaterial", "AdaptationEvidence", "AdaptationResult"] },
  { file: "packages/studio/src/api/tianmo-adaptation-store.ts", pkg: "@skoob/tianmo", symbols: ["AdaptationResult", "AdaptationSnapshot"], typeOnly: true },
];

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (!statSync(full).isDirectory()) {
      if ((entry.endsWith(".ts") || entry.endsWith(".tsx")) && !entry.endsWith(".test.ts") && !entry.endsWith(".d.ts")) {
        out.push(full);
      }
      continue;
    }
    if (entry === "node_modules" || entry === "dist" || entry === "output" || entry === "audit" || entry === "simulations") continue;
    out.push(...listTsFiles(full));
  }
  return out;
}

const SCOPED_DIRS = ["packages/studio/src", "packages/core/src"];

function isAllowed(file: string, pkg: string): boolean {
  const relative = file.slice(repoRoot.length + 1);
  return ALLOWED.some((rule) => relative === rule.file && rule.imports.includes(pkg));
}

function isIntegrationAllowed(file: string, node: ts.ImportDeclaration): boolean {
  if (!ts.isStringLiteral(node.moduleSpecifier)) return false;
  const rule = INTEGRATIONS.find(rule => rule.file === file && rule.pkg === node.moduleSpecifier.getText().slice(1, -1));
  const clause = node.importClause;
  const bindings = clause?.namedBindings;
  return Boolean(rule && clause && !clause.name && bindings && ts.isNamedImports(bindings)
    && bindings.elements.length > 0 && bindings.elements.every(element =>
      rule.symbols.includes((element.propertyName ?? element.name).text)
      && (!rule.typeOnly || clause.isTypeOnly || element.isTypeOnly)));
}

describe("engine boundary", () => {
  it("studio/core only import engine implementations at whitelisted seams", () => {
    const violations: string[] = [];
    for (const dir of SCOPED_DIRS) {
      for (const file of listTsFiles(join(repoRoot, dir))) {
        const source = readFileSync(file, "utf-8");
        const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
        for (const node of parsed.statements) {
          if ((!ts.isImportDeclaration(node) && !ts.isExportDeclaration(node)) || !node.moduleSpecifier || !ts.isStringLiteral(node.moduleSpecifier)) continue;
          const pkg = node.moduleSpecifier.text;
          if (!/^@skoob\/(?:tianwang|tianyan|tianmo)(?:\/|$)/u.test(pkg)) continue;
          const relative = file.slice(repoRoot.length + 1);
          if (!isAllowed(file, pkg) && !(ts.isImportDeclaration(node) && isIntegrationAllowed(relative, node))) {
            violations.push(`${relative} -> ${pkg}`);
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("new integration grants reject added symbols, namespace imports and runtime imports into type-only stores", () => {
    const allowed = (file: string, source: string) => isIntegrationAllowed(file,
      ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true).statements[0] as ts.ImportDeclaration);
    const file = "packages/studio/src/api/tianmo-adaptation-store.ts";
    expect(allowed(file, 'import type { AdaptationResult } from "@skoob/tianmo";')).toBe(true);
    expect(allowed(file, 'import { AdaptationResult } from "@skoob/tianmo";')).toBe(false);
    expect(allowed(file, 'import type { AdaptationResult, HotboardService } from "@skoob/tianmo";')).toBe(false);
    expect(allowed(file, 'import * as engine from "@skoob/tianmo";')).toBe(false);
    expect(allowed(file + ".copy.ts", 'import type { AdaptationResult } from "@skoob/tianmo";')).toBe(false);
  });
});
