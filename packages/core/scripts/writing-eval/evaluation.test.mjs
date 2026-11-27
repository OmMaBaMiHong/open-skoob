import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { buildPair, runEvaluation, makeBlindPacket, validateReview } from './evaluation.mjs';

const scene = {
  id: 'keys', chapter: 3, title: '钥匙', targetCharacters: 400,
  outline: '弟弟借账本，姐姐只把账本递出，钥匙始终由姐姐保管。',
  facts: [{ id: 'key-owner', text: '钥匙一直在姐姐手里，弟弟没有取得钥匙。' }],
  requiredChanges: ['弟弟拿到账本'], forbiddenChanges: ['弟弟知道信的内容'],
  styleGuide: '只用弟弟的有限视角，姐姐回避谈信。',
  history: [1, 2].map(chapter => ({ chapter, content: '窗外的风吹动院子里那棵老槐树。' })),
};
const config = { model: 'test-model', service: 'test', temperature: 0.8, maxTokens: 1500, repeats: 1 };
const content = '# 第3章 钥匙\n姐姐把账本推过去，钥匙还握在她手里。\n' + '弟弟翻着纸页，没有再问。'.repeat(35);
const response = { content, finishReason: 'stop', usage: { promptTokens: 50, completionTokens: 100, totalTokens: 150 } };

test('both arms retain identical facts, history and output contract; only preparation differs', () => {
  const pair = buildPair(scene, '正文 Skill');
  assert.equal(pair.length, 2);
  assert.equal(pair[0].messages[0].content, pair[1].messages[0].content);
  for (const arm of pair) {
    assert.ok(arm.messages[1].content.includes(scene.facts[0].text));
    assert.ok(arm.messages[1].content.includes(scene.history[0].content));
    assert.ok(arm.messages[1].content.includes(scene.forbiddenChanges[0]));
    assert.ok(arm.messages[1].content.includes('400'));
  }
  assert.ok(!pair[0].messages[1].content.includes(scene.styleGuide));
  assert.ok(pair[1].messages[1].content.includes(scene.styleGuide));
  assert.ok(pair[1].messages[1].content.includes('此前章节的重复叙述'));
});

test('persists successful first drafts, usage, hashes, and resumes without extra calls', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'writing-eval-'));
  let calls = 0;
  const generate = async () => { calls++; return response; };
  try {
    const first = await runEvaluation({ dir, scenes: [scene], skill: '正文 Skill', config, generate });
    assert.equal(calls, 2);
    assert.equal(first.records.filter(r => r.status === 'complete').length, 2);
    assert.equal(first.records[0].usage.totalTokens, 150);
    assert.match(first.records[0].requestHash, /^[a-f0-9]{64}$/);
    assert.equal(first.records[0].reviewStatus, 'pending');
    assert.equal(first.records[0].metrics.aiProbability, undefined);
    await runEvaluation({ dir, scenes: [scene], skill: '正文 Skill', config, generate });
    assert.equal(calls, 2);
    await assert.rejects(runEvaluation({ dir, scenes: [scene], skill: '正文 Skill', config: { ...config, model: 'other' }, generate }), /configuration|配置/);
    assert.equal(calls, 2);
    // Changed/corrupted results may not silently be accepted as a completed request.
    const stored = JSON.parse(await readFile(join(dir, first.records[0].file), 'utf8'));
    stored.content += 'changed';
    await writeFile(join(dir, first.records[0].file), JSON.stringify(stored));
    await assert.rejects(runEvaluation({ dir, scenes: [scene], skill: '正文 Skill', config, generate }), /hash|校验/);
    assert.equal(calls, 2);
  } finally { await rm(dir, { recursive: true }); }
});

test('transport failure is retained; explicit retry only reruns failed cells', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'writing-eval-'));
  let calls = 0;
  const generate = async () => { calls++; if (calls === 1) throw new Error('upstream contains a secret'); return response; };
  try {
    const first = await runEvaluation({ dir, scenes: [scene], skill: 'Skill', config, generate });
    assert.equal(first.records.filter(r => r.status === 'failed').length, 1);
    assert.ok(!JSON.stringify(first).includes('upstream contains a secret'));
    await runEvaluation({ dir, scenes: [scene], skill: 'Skill', config, generate });
    assert.equal(calls, 2);
    const retried = await runEvaluation({ dir, scenes: [scene], skill: 'Skill', config, generate, retryFailed: true });
    assert.equal(calls, 3);
    assert.equal(retried.records.filter(r => r.status === 'complete').length, 2);
    assert.equal(retried.attempts.length, 3);
  } finally { await rm(dir, { recursive: true }); }
});

test('empty and truncated outputs never become complete or enter blind review', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'writing-eval-'));
  let calls = 0;
  try {
    const result = await runEvaluation({ dir, scenes: [scene], skill: 'Skill', config,
      generate: async () => (++calls === 1 ? { ...response, content: '' } : { ...response, finishReason: 'length' }) });
    assert.deepEqual(result.records.map(r => r.status).sort(), ['invalid', 'invalid']);
    assert.equal(makeBlindPacket([scene], result.records).packet.pairs.length, 0);
    assert.equal(result.attempts.length, 2);
  } finally { await rm(dir, { recursive: true }); }
});

test('blind packet excludes arm/model/metrics while retaining review facts; mapping is separate', () => {
  const records = ['control', 'preflight'].map(arm => ({
    id: `keys-1-${arm}`, sceneId: 'keys', repeat: 1, arm, content, status: 'complete', model: 'test-model', metrics: { x: 1 },
  }));
  const { packet, mapping } = makeBlindPacket([scene], records);
  assert.equal(packet.pairs.length, 1);
  const text = JSON.stringify(packet);
  for (const hidden of ['control', 'preflight', 'test-model', 'metrics']) assert.ok(!text.includes(hidden));
  assert.equal(packet.pairs[0].facts[0].id, 'key-owner');
  assert.equal(mapping.length, 2);
  assert.deepEqual(new Set(mapping.map(item => item.arm)), new Set(['control', 'preflight']));
});

test('review requires each fact, grounded quotations and explicit unknowns; no fabricated evidence', () => {
  const review = { reviewer: 'editor', facts: [{ id: 'key-owner', verdict: 'supported', quote: '钥匙还握在她手里' }],
    scores: { naturalness: 4, voice: 3, progression: 4 }, note: '语气克制。' };
  assert.deepEqual(validateReview(scene, content, review), []);
  assert.ok(validateReview(scene, content, { ...review, facts: [] }).length > 0);
  assert.ok(validateReview(scene, content, { ...review, facts: [{ id: 'key-owner', verdict: 'violated', quote: '他偷走了钥匙' }] }).length > 0);
  assert.deepEqual(validateReview(scene, content, { ...review, facts: [{ id: 'key-owner', verdict: 'unknown', quote: '' }] }), []);
});

test('interrupted partial drafts remain diagnostic evidence without exposing raw provider errors', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'writing-eval-'));
  try {
    const result = await runEvaluation({ dir, scenes: [scene], skill: 'Skill', config,
      generate: async () => { throw Object.assign(new Error('secret header'), { name: 'PartialResponseError', partialContent: '姐姐把账本递给' }); } });
    assert.equal(result.records[0].status, 'failed');
    assert.equal(result.records[0].content, '姐姐把账本递给');
    assert.equal(result.records[0].errorCode, 'interrupted_partial');
    assert.ok(!JSON.stringify(result).includes('secret header'));
  } finally { await rm(dir, { recursive: true }); }
});

test('CLI dry run makes eight request cells without credentials; incomplete reviews cannot be summarized', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'writing-eval-'));
  const exec = promisify(execFile);
  try {
    const result = await exec(process.execPath, ['--import', 'tsx', new URL('./run.mjs', import.meta.url).pathname, '--out', dir]);
    assert.equal(JSON.parse(result.stdout).modelCalls, 0);
    assert.equal(JSON.parse(result.stdout).proposedCalls, 8);
    const packet = { pairs: [] };
    await writeFile(join(dir, 'blind-123456abcdef.json'), JSON.stringify(packet));
    await writeFile(join(dir, 'key-123456abcdef.json'), '[]');
    await writeFile(join(dir, 'reviews.json'), '[]');
    await writeFile(join(dir, 'results.json'), '{"records":[]}');
    await assert.rejects(exec(process.execPath, ['--import', 'tsx', new URL('./review.mjs', import.meta.url).pathname,
      '--packet', join(dir, 'blind-123456abcdef.json'), '--reviews', join(dir, 'reviews.json')]), error => error.code === 2);
  } finally { await rm(dir, { recursive: true }); }
});

test('review CLI keeps unknown facts separate after validating a complete paired review', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'writing-eval-'));
  try {
    const [fixture] = JSON.parse(await readFile(new URL('./scenes.json', import.meta.url), 'utf8'));
    const records = ['control', 'preflight'].map(arm => ({ id: `${fixture.id}-1-${arm}`, sceneId: fixture.id, repeat: 1, arm, content, status: 'complete' }));
    const { packet, mapping } = makeBlindPacket([fixture], records);
    const reviews = packet.pairs.flatMap(pair => pair.drafts.map(d => ({ pairId: pair.pairId, label: d.label, reviewer: 'test-fixture',
      facts: fixture.facts.map(f => ({ id: f.id, verdict: 'unknown', quote: '' })), scores: { naturalness: 3, voice: 3, progression: 3 } })));
    for (const [name, value] of Object.entries({ 'blind-123456abcdef.json': packet, 'key-123456abcdef.json': mapping, 'results.json': { records }, 'reviews.json': reviews })) {
      await writeFile(join(dir, name), JSON.stringify(value));
    }
    const result = await promisify(execFile)(process.execPath, ['--import', 'tsx', new URL('./review.mjs', import.meta.url).pathname,
      '--packet', join(dir, 'blind-123456abcdef.json'), '--reviews', join(dir, 'reviews.json')]);
    const summary = JSON.parse(result.stdout);
    assert.equal(summary.control.factsSupported, 0);
    assert.equal(summary.preflight.factsUnknown, 1);
  } finally { await rm(dir, { recursive: true }); }
});
