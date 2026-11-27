#!/usr/bin/env node
/**
 * 统一组件治理守门（docs/plans/2026-10-05-unified-component-governance.md 总验收）
 *
 * 门 1（P1 记忆中枢）：记忆表的 SQL 直查只允许出现在 packages/memory/src/**（唯一属主）。
 *      业务代码必须走 @skoob/memory 的 API（MemoryDB 组装根 / AgentMemoryStore / 召回端口）。
 *      扫描范围=生产代码（排除测试与迁移 SQL）。
 *
 * 后续门随批次追加：门 2（P2 模型调度器）=LLMConfig/pi Model 构建白名单；
 * 门 3（P3 执行器核心）=执行器装配样板唯一。
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const repoRoot = join(import.meta.dirname, "../..");

const MEMORY_TABLE_PATTERN = /memory_fact|memory_summary|memory_hook|agent_memory_(sources|source_revisions|items|revisions|evidence|access|events|jobs|index_scopes)/u;
/**
 * 记忆表的唯一属主目录（SQL 只许住这里；迁移 .sql 不在扫描范围）。
 * 注：agent_memory_session_* 三张表是委托执行器的会话检查点基建（不是记忆内容），
 * 由 P3-4 会话统一契约治理，不进本门。
 */
const MEMORY_OWNER_PREFIX = "packages/memory/src/";

function* listTsFiles(dir) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === "node_modules" || entry === "dist" || entry === "output" || entry === "__tests__" || entry === "simulations") continue;
      yield* listTsFiles(full);
      continue;
    }
    if (!/\.(?:ts|tsx|mts)$/u.test(entry)) continue;
    if (/\.test\.(?:ts|tsx|mts)$/u.test(entry) || entry.endsWith(".d.ts")) continue;
    yield full;
  }
}

const violations = [];
for (const base of ["packages/core/src", "packages/studio/src", "packages/engines", "packages/memory/src"]) {
  const absBase = join(repoRoot, base);
  for (const file of listTsFiles(absBase)) {
    const rel = file.slice(repoRoot.length + 1);
    if (rel.startsWith(MEMORY_OWNER_PREFIX)) continue; // 唯一属主
    const text = readFileSync(file, "utf-8");
    for (const [index, line] of text.split("\n").entries()) {
      const trimmed = line.trim();
      if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) continue; // 注释不算旁路
      if (MEMORY_TABLE_PATTERN.test(line)) {
        violations.push(`${rel}:${index + 1} 记忆表名出现在属主之外: ${line.trim().slice(0, 120)}`);
      }
    }
  }
}

if (violations.length > 0) {
  console.error(`[guard:architecture] 记忆统一门被击穿——记忆表 SQL/表名只允许存在于 ${MEMORY_OWNER_PREFIX}`);
  for (const v of violations) console.error("  " + v);
  process.exit(1);
}
console.log("[guard:architecture] 门1 记忆中枢唯一性 ✓（记忆表 SQL 仅存在于 packages/memory/src）");

// ── 门 2（P2 模型调度器）：平台属主骨架禁令 ──────────────────────────────
// 病灶特征：同一处代码既 runAsUser(属主) 又 createLLMClient——即「属主建客户端」
// 骨架的复制粘贴（P2-1 收编了 3 份）。全库唯一合法住址 = llm/model-resolver.ts。
const SKELETON_WINDOW = 25;
const skeletonViolations = [];
for (const base of ["packages/studio/src", "packages/core/src"]) {
  for (const file of listTsFiles(join(repoRoot, base))) {
    const rel = file.slice(repoRoot.length + 1);
    if (rel.endsWith("llm/model-resolver.ts")) continue; // 唯一入口
    const text = readFileSync(file, "utf-8");
    const linesArr = text.split("\n");
    for (const [index, line] of linesArr.entries()) {
      if (!line.includes("createLLMClient(")) continue;
      const from = Math.max(0, index - SKELETON_WINDOW);
      const to = Math.min(linesArr.length, index + SKELETON_WINDOW);
      if (linesArr.slice(from, to).some(l => l.includes("runAsUser("))) {
        skeletonViolations.push(`${rel}:${index + 1} createLLMClient 邻域出现 runAsUser（属主骨架残留，应收进模型调度器）`);
      }
    }
  }
}
if (skeletonViolations.length > 0) {
  console.error("[guard:architecture] 门2 模型调度器唯一性被击穿——属主骨架残留：");
  for (const v of skeletonViolations) console.error("  " + v);
  process.exit(1);
}
console.log("[guard:architecture] 门2 模型调度器唯一性 ✓（属主建客户端骨架全库仅 model-resolver 一处）");

// ── 门 3（P3 执行器核心）：pi 循环实例化点白名单 ────────────────────────────
// 全站唯一的工具循环来自 pi-agent-core。业务提供 prepared options，只有内核创建 Agent。
const AGENT_HOST_ALLOWLIST = new Set([
  "packages/core/src/agent/runtime/loop.ts",
]);
const loopViolations = [];
for (const base of ["packages/studio/src", "packages/core/src"]) {
  for (const file of listTsFiles(join(repoRoot, base))) {
    const rel = file.slice(repoRoot.length + 1);
    if (!AGENT_HOST_ALLOWLIST.has(rel)) {
      const text = readFileSync(file, "utf-8");
      for (const [index, line] of text.split("\n").entries()) {
        if (/\b(?:createRuntimeAgent|executeRuntimeAgent)\s*\(|\bnew\s+Agent\s*\(/u.test(line)) {
          loopViolations.push(rel + ":" + (index + 1) + " pi 循环实例化出现在白名单宿主之外");
        }
      }
    }
  }
}
if (loopViolations.length > 0) {
  console.error("[guard:architecture] 门3 执行器唯一性被击穿——createRuntimeAgent 白名单外实例化：");
  for (const v of loopViolations) console.error("  " + v);
  process.exit(1);
}
console.log("[guard:architecture] 门3 执行器唯一性 ✓（仅 runtime/loop 创建并运行 pi Agent，业务走同一会话生命周期）");

// ── 门 4：聊天连接和输入控件的唯一属主，禁止重新在业务页复制控制器 ─────────
const interactionViolations=[];
for(const base of ["packages/web/src/pages","packages/web/src/components"]){
  for(const file of listTsFiles(join(repoRoot,base))){
    const rel=file.slice(repoRoot.length+1),source=readFileSync(file,"utf8");
    if(/\buseGeneralAgent\s*\(/u.test(source)) interactionViolations.push(`${rel} 业务视图直接创建 General 连接，应消费 useAgentConversation`);
  }
}
for(const [file,required] of [
  ["packages/core/src/agent/agent-session.ts","runRuntimeSession"],
  ["packages/core/src/agent/general/runtime.ts","runRuntimeSession"],
  ["packages/studio/src/api/agent-delegation/task-executor.ts","runRuntimeSession"],
  ["packages/studio/src/api/general-agent/review-executor.ts","runRuntimeSession"],
  ["packages/studio/src/api/general-agent/worker.ts","runToolReceiptLifecycle"],
  ["packages/studio/src/api/agent-delegation/service.ts","runToolReceiptLifecycle"],
]){
  if(!readFileSync(join(repoRoot,file),"utf8").includes(required)) interactionViolations.push(`${file} 未使用共同生命周期 ${required}`);
}
if(interactionViolations.length){console.error("[guard:architecture] 门4 交互属主被击穿：");for(const error of interactionViolations)console.error(`  ${error}`);process.exit(1);}
console.log("[guard:architecture] 门4 交互控制器与持久工具生命周期 ✓");
