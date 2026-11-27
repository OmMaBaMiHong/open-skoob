import { parseArgs } from 'node:util';
import { readFile, mkdir, writeFile, access } from 'node:fs/promises';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { buildPair, runEvaluation, makeBlindPacket, writeJson } from './evaluation.mjs';

const { values } = parseArgs({ options: {
  out: { type: 'string' }, 'project-root': { type: 'string' }, service: { type: 'string' }, model: { type: 'string' },
  scenes: { type: 'string' }, repeats: { type: 'string', default: '1' }, run: { type: 'boolean', default: false },
  'retry-failed': { type: 'boolean', default: false }, help: { type: 'boolean', default: false },
} });
if (values.help || !values.out) {
  console.log('node --import tsx packages/core/scripts/writing-eval/run.mjs --out DIR [--scenes id,id] [--repeats 1] [--run --project-root ROOT --service SERVICE --model MODEL] [--retry-failed]\n默认只生成请求，不调用模型。--run 必须显式指定现有线路和模型。');
  process.exit(values.help ? 0 : 1);
}
const here = dirname(fileURLToPath(import.meta.url));
const allScenes = JSON.parse(await readFile(join(here, 'scenes.json'), 'utf8'));
const requested = values.scenes?.split(',');
if (requested?.some(id => !allScenes.some(s => s.id === id))) throw new Error('Unknown scene id');
const scenes = requested ? allScenes.filter(s => requested.includes(s.id)) : allScenes;
const skill = await readFile(join(here, '../../src/creation-loop/skills/小说正文-Skill.md'), 'utf8');
const repeats = Number(values.repeats);
if (!Number.isInteger(repeats) || repeats < 1 || repeats > 10) throw new Error('repeats must be 1..10');
const out = resolve(values.out);
await mkdir(out, { recursive: true });
const config = { service: values.service ?? null, model: values.model ?? null, temperature: 0.8, maxTokens: 3000, repeats };
if (!values.run) {
  await writeJson(join(out, 'dry-run.json'), {
    scope: 'prompt-level ablation', proposedCalls: scenes.length * 2 * repeats, config,
    cases: scenes.map(scene => ({ sceneId: scene.id, requests: buildPair(scene, skill) })),
  });
  console.log(JSON.stringify({ mode: 'dry-run', proposedCalls: scenes.length * 2 * repeats, modelCalls: 0, path: join(out, 'dry-run.json') }));
  process.exit(0);
}
if (!values.service || !values.model || !values['project-root']) throw new Error('--run requires --service, --model and --project-root; no implicit account/model fallback');
const { loadProjectConfig } = await import('../../src/utils/config-loader.ts');
const { createLLMClient, chatCompletion } = await import('../../src/llm/provider.ts');
const project = await loadProjectConfig(resolve(values['project-root']), { consumer: 'cli', cli: { service: values.service, model: values.model } });
if (project.llm.model !== values.model) throw new Error('Resolved model differs from requested model');
// Record routing and sampling settings, never the secret key or an entire config object.
const experimentConfig = { ...config, endpoint: project.llm.baseUrl ?? null,
  apiFormat: project.llm.apiFormat ?? 'chat', thinkingBudget: project.llm.thinkingBudget ?? 0,
  extraHash: createHash('sha256').update(JSON.stringify(project.llm.extra ?? {})).digest('hex') };
const client = createLLMClient(project.llm);
// One writer process per run directory. Concurrent invocations must not double-bill the same cell.
const { open, unlink } = await import('node:fs/promises');
const lockPath = join(out, 'run.lock');
const lock = await open(lockPath, 'wx');
await lock.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
let report;
try {
  report = await runEvaluation({ dir: out, scenes, skill, config: experimentConfig, retryFailed: values['retry-failed'],
    generate: (messages, settings) => chatCompletion(client, settings.model, messages, {
      temperature: settings.temperature, maxTokens: settings.maxTokens, retry: false, signal: AbortSignal.timeout(180_000),
    }),
    onProgress: event => console.log(JSON.stringify(event)),
  });
} finally { await lock.close(); await unlink(lockPath); }

const digest = createHash('sha256').update(JSON.stringify(report.records.map(r => [r.id, r.status, r.contentHash]))).digest('hex').slice(0, 12);
const packetPath = join(out, `blind-${digest}.json`);
let exists = false;
try { await access(packetPath); exists = true; } catch (error) { if (error.code !== 'ENOENT') throw error; }
if (!exists) {
  const { packet, mapping } = makeBlindPacket(scenes, report.records);
  await writeJson(join(out, `key-${digest}.json`), mapping);
  await writeJson(packetPath, packet);
  await writeFile(join(out, `blind-${digest}.md`), ['# 首稿盲读包', packet.instructions, ...packet.pairs.map(pair => [
    `## ${pair.title}（${pair.pairId}）`, pair.outline, `目标文风：${pair.targetStyle}`,
    '待核对事实：', ...pair.facts.map(f => `- ${f.id}: ${f.text}`),
    ...pair.drafts.map(d => `### ${d.label}\n\n${d.content}`),
  ].join('\n\n'))].join('\n\n'), { mode: 0o600 });
  await writeJson(join(out, `reviews-${digest}.json`), packet.pairs.flatMap(pair => pair.drafts.map(draft => ({
    pairId: pair.pairId, label: draft.label, reviewer: '',
    facts: pair.facts.map(f => ({ id: f.id, verdict: 'unknown', quote: '' })),
    scores: { naturalness: null, voice: null, progression: null }, note: '',
  }))));
}
const summary = {
  scope: 'prompt-level ablation; no quality verdict until review',
  cells: report.records.length, complete: report.records.filter(r => r.status === 'complete').length,
  invalid: report.records.filter(r => r.status === 'invalid').length, failed: report.records.filter(r => r.status === 'failed').length,
  attempts: report.attempts.length,
  reportedTokens: report.attempts.reduce((sum, a) => sum + (a.usage?.totalTokens ?? 0), 0),
  attemptsWithoutUsage: report.attempts.filter(a => a.usage == null).length,
  providerCost: 'Usage is reported, not reconciled billing. Failed calls may still cost tokens.',
  blindPacket: packetPath,
};
await writeJson(join(out, 'summary.json'), summary);
console.log(JSON.stringify(summary));
if (summary.failed || summary.invalid) process.exitCode = 2;
