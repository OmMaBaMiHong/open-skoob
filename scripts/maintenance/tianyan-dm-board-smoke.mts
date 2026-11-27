/**
 * 一次性冒烟:真模型跑一场小仿真,验证认知板(FACT/FAIL/CLAIM)+私信密谋线
 * (send_dm)+trajectory 暗线收割(board_log/dm_log)全链路。
 *
 * 机制级端到端已由 wonderwall.service.test.ts 的 fake LLM 覆盖;本脚本验证的是
 * 「真模型会不会真发 send_dm / record_memo」这个 prompt-following 行为。
 * 4 角色 × 3 轮 ≈ 12 次决策调用,deepseek 档成本可忽略。
 *
 * 模型配置:本地库没有用户级配置,显式指定 service/model/baseUrl,key 从项目
 * .env 走 getServiceApiKey 的环境变量回落(deepseek→DEEPSEEK_API_KEY,gaotk→GAOTK_API_KEY)。
 *
 * 用法:npx tsx scripts/maintenance/tianyan-dm-board-smoke.mts [--rounds 3]
 *       [--service deepseek] [--model deepseek-chat] [--baseUrl https://api.deepseek.com]
 * 产物:simulations/e2e-dm-board-smoke/(shared_board.jsonl/twitter.db/trajectory.json)
 */
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createStudioLlmGateway } from "../../packages/studio/src/api/studio-llm-gateway.js";
import { WonderwallService } from "../../packages/engines/tianyan/dist/wonderwall/wonderwall.service.js";

const args = process.argv.slice(2);
const argOf = (name: string, fallback: string): string => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? String(args[i + 1]) : fallback;
};
const root = process.cwd();
const rounds = Number(argOf("--rounds", "3")) || 3;
const service = argOf("--service", "deepseek");
const model = argOf("--model", "deepseek-chat");
const baseUrl = argOf("--baseUrl", "https://api.deepseek.com");
const simId = "e2e-dm-board-smoke";
const simDir = join(root, "simulations", simId);

// 把项目 .env 灌进 process.env:getServiceApiKey 无身份时按 <SERVICE>_API_KEY 回落。
const envPath = join(root, ".env");
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, "utf-8").split("\n")) {
    const m = /^([A-Z_]+)=(.*)$/.exec(line.trim());
    if (m && !(m[1]! in process.env)) process.env[m[1]!] = m[2]!;
  }
}

const keyName = `${service.replace(/[^a-zA-Z0-9]/gu, "_").toUpperCase()}_API_KEY`;
if (!process.env[keyName]) {
  console.error(`[smoke] 环境变量 ${keyName} 不存在(项目 .env 里没有这家服务的 key)。`);
  process.exit(1);
}
const llmConfig = { service, model, baseUrl } as Parameters<typeof createStudioLlmGateway>[0]["config"];
console.log(`[smoke] LLM: service=${service} model=${model} baseUrl=${baseUrl} key=从 ${keyName} 解析`);

const gateway = await createStudioLlmGateway({ projectRoot: root, config: llmConfig, timeoutMs: 120_000 });
console.log(`[smoke] 网关就绪 model=${gateway.model}`);

// 干净现场:上次冒烟残留清掉(机制级回归不用旧库)。
if (existsSync(simDir)) rmSync(simDir, { recursive: true, force: true });
mkdirSync(simDir, { recursive: true });

const svc = new WonderwallService(gateway);
const result = await svc.runSimulation({
  simulationId: simId,
  simulationDir: simDir,
  simulationRequirement: "大周朝堂:宁王暗中筹备起兵,兵部侍郎沈砚是他的密友,御史中丞裴照忠心朝廷已起疑,清流言官顾清词观望风色。推演朝堂舆论与各方暗流。",
  platforms: ["twitter"],
  roundsPerPlatform: rounds,
  agentConfigs: [
    { agent_id: 0, name: "宁王", agent_type: "faction_leader", activity_level: 0.9, plot_participation: 95, stance: "opposing" },
    { agent_id: 1, name: "沈砚", agent_type: "protagonist", activity_level: 0.8, plot_participation: 85, stance: "opposing" },
    { agent_id: 2, name: "裴照", agent_type: "antagonist", activity_level: 0.9, plot_participation: 90, stance: "supportive" },
    { agent_id: 3, name: "顾清词", agent_type: "supporting", activity_level: 0.7, plot_participation: 60, stance: "neutral" },
  ],
  agentRelations: {
    "宁王": [{ other: "沈砚", rel: "ALLIED_WITH" }, { other: "裴照", rel: "OPPOSES" }],
    "沈砚": [{ other: "宁王", rel: "ALLIED_WITH" }, { other: "裴照", rel: "OPPOSES" }],
    "裴照": [{ other: "宁王", rel: "OPPOSES" }, { other: "沈砚", rel: "OPPOSES" }],
    "顾清词": [{ other: "裴照", rel: "ALLIED_WITH" }],
  },
  activation: {
    initialPosts: [
      { author: "裴照", content: "近来京西大营调防频繁,粮车出入俱在夜半,此事蹊跷。" },
      { author: "顾清词", content: "朝堂之上风平浪静,水面之下怕是不太平。" },
    ],
    hotTopics: ["京西大营调防", "宁王动向"],
    narrativeDirection: "藩王密谋起兵与朝臣察觉的暗战",
  },
});

console.log(`[smoke] 仿真结束 success=${result.success} message=${result.message}`);
if (!result.success) process.exit(1);

// ── 产物盘点 ──
const boardFile = join(simDir, "shared_board.jsonl");
if (existsSync(boardFile)) {
  const entries = readFileSync(boardFile, "utf-8").trim().split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as { kind: string; agent_name: string; text: string; round: number });
  console.log(`[smoke] 认知板 ${entries.length} 条:`);
  for (const e of entries) console.log(`   [${e.kind}·R${e.round}] ${e.agent_name}: ${e.text}`);
} else {
  console.log("[smoke] 认知板:没有任何条目(模型没发 record_memo——记录下来待评估提示词)");
}

const traj = JSON.parse(readFileSync(join(simDir, "trajectory.json"), "utf-8")) as {
  dm_log?: Record<string, Array<{ sender: string; receiver: string; content: string }>>;
  actions?: Array<{ action_type: string; agent_name: string }>;
};
const dms = traj.dm_log?.twitter ?? [];
console.log(`[smoke] 私信 ${dms.length} 条:`);
for (const d of dms) console.log(`   ${d.sender} → ${d.receiver}: ${d.content}`);
const actionTally: Record<string, number> = {};
for (const a of traj.actions ?? []) actionTally[String(a.action_type)] = (actionTally[String(a.action_type)] ?? 0) + 1;
console.log(`[smoke] 动作分布:`, JSON.stringify(actionTally));
console.log(`[smoke] 检查点: checkpoint.bin ${existsSync(join(simDir, "checkpoint.bin")) ? "在" : "无"};trajectory.board_log=${(traj as { board_log?: unknown[] }).board_log?.length ?? 0} 条`);
