import { createHash, randomInt, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { prepareWritingPreflight, findRepeatedNarration } from '../../src/utils/writing-preflight.ts';
import { buildLengthSpec, countChapterLength, isOutsideHardRange } from '../../src/utils/length-metrics.ts';

const hash = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');

export function buildPair(scene, skill) {
  const system = `你是小说正文写手，按以下统一正文 Skill 写作。只输出本章标题及正文。\n\n${skill}`;
  const common = [
    `本章：第${scene.chapter}章 ${scene.title}；目标约 ${scene.targetCharacters} 字。`,
    `已确认章纲：${scene.outline}`,
    `不可变事实：\n${scene.facts.map(f => `- ${f.text}`).join('\n')}`,
    `必须发生：\n${scene.requiredChanges.join('\n')}`,
    `不得增改：\n${scene.forbiddenChanges.join('\n')}`,
    `此前正文（只作历史证据，不自动视为优秀范文）：\n${scene.history.filter(c => c.chapter < scene.chapter).map(c => `第${c.chapter}章\n${c.content}`).join('\n\n')}`,
    '不要输出解释、清单或审查报告。直接写正文。',
  ].join('\n\n');
  const prepared = prepareWritingPreflight({ chapterNumber: scene.chapter, language: 'zh',
    sources: [{ source: 'story/style_guide.md', reason: '固定场景的目标文风', excerpt: scene.styleGuide }], recentChapters: scene.history });
  return ['control', 'preflight'].map(arm => ({ arm, messages: [
    { role: 'system', content: system },
    { role: 'user', content: common + (arm === 'preflight' ? `\n\n${prepared.prompt}` : '') },
  ] }));
}

async function readJson(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export async function writeJson(path, value) {
  const temp = `${path}.${randomUUID()}.tmp`;
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await rename(temp, path);
}

function measure(scene, content) {
  const prose = content.replace(/^#.*$/gm, '').trim();
  const characters = countChapterLength(prose, 'zh_chars');
  const repeated = findRepeatedNarration(scene.history, scene.chapter).filter(item => prose.includes(item.text));
  return {
    characters, withinLengthRange: !isOutsideHardRange(characters, buildLengthSpec(scene.targetCharacters, 'zh')),
    reusedNarration: repeated.map(item => item.text),
    paragraphCount: prose.split(/\n\s*\n/).filter(Boolean).length,
    hasChapterHeading: /^#\s/.test(content.trim()),
    commentaryMarkers: ['写前资料', '自检清单', '<AGENTS_JSON>', '```'].filter(marker => content.includes(marker)),
  };
}

/** Offline experiment only: no book state, automatic rewrites, detector calls, or credential storage. */
export async function runEvaluation({ dir, scenes, skill, config, generate, retryFailed = false, onProgress = () => {} }) {
  if (!Number.isInteger(config.repeats) || config.repeats < 1 || config.repeats > 10) throw new Error('repeats must be 1..10');
  if (new Set(scenes.map(s => s.id)).size !== scenes.length || scenes.some(s => !/^[a-z0-9-]+$/.test(s.id))) throw new Error('Invalid/duplicate scene id');
  await mkdir(dir, { recursive: true });
  const identity = { version: 1, config, scenesHash: hash(scenes), skillHash: hash(skill) };
  const identityHash = hash(identity);
  const manifestPath = join(dir, 'manifest.json');
  const existing = await readJson(manifestPath);
  if (existing && existing.identityHash !== identityHash) throw new Error('Evaluation configuration changed; use a new output directory');
  if (!existing) await writeJson(manifestPath, { ...identity, identityHash, startedAt: new Date().toISOString(), scope: 'prompt-level ablation, not production end-to-end' });
  const records = [], attempts = [];
  for (let repeat = 1; repeat <= config.repeats; repeat++) {
    for (const [sceneIndex, scene] of scenes.entries()) {
      const pair = buildPair(scene, skill);
      if ((sceneIndex + repeat) % 2 === 0) pair.reverse(); // Alternate which arm runs first.
      for (const request of pair) {
        const id = `${scene.id}-${repeat}-${request.arm}`;
        const file = `${id}.json`;
        const requestHash = hash({ messages: request.messages, config });
        const previous = await readJson(join(dir, file));
        if (previous && (previous.requestHash !== requestHash || previous.attempts.some(a => a.contentHash !== hash(a.content)))) throw new Error(`Saved result hash mismatch: ${id}`);
        let result = previous;
        if (!result || (retryFailed && result.status !== 'complete')) {
          onProgress({ id, status: 'running' });
          const start = Date.now();
          let attempt;
          try {
            const response = await generate(request.messages, config);
            const content = response.content ?? '';
            const verifiedStop = ['stop', 'end_turn'].includes(response.finishReason);
            const valid = Boolean(content.trim()) && verifiedStop;
            attempt = { status: valid ? 'complete' : 'invalid', content, contentHash: hash(content),
              finishReason: response.finishReason ?? 'unknown', usage: response.usage ?? null,
              errorCode: !content.trim() ? 'empty_output' : !verifiedStop ? 'unverified_or_incomplete_output' : null,
              metrics: measure(scene, content), durationMs: Date.now() - start, at: new Date().toISOString() };
          } catch (error) {
            // Upstream error messages can include request headers/keys. Keep a bounded classification only.
            const content = error?.name === 'PartialResponseError' && typeof error.partialContent === 'string' ? error.partialContent : '';
            attempt = { status: 'failed', content, contentHash: hash(content), errorCode: content ? 'interrupted_partial' : error?.name === 'AbortError' || error?.name === 'TimeoutError' ? 'timeout_or_abort' : 'provider_error',
              usage: null, metrics: null, durationMs: Date.now() - start, at: new Date().toISOString() };
          }
          result = { id, file, sceneId: scene.id, repeat, arm: request.arm, requestHash, messages: request.messages,
            ...attempt, reviewStatus: 'pending', attempts: [...(previous?.attempts ?? []), attempt] };
          await writeJson(join(dir, file), result);
          onProgress({ id, status: result.status, errorCode: result.errorCode, durationMs: result.durationMs });
        }
        if (result.contentHash !== hash(result.content)) throw new Error(`Saved content hash mismatch: ${id}`);
        records.push(result);
        attempts.push(...result.attempts.map(a => ({ id, ...a })));
      }
    }
  }
  const report = { identityHash, records, attempts };
  await writeJson(join(dir, 'results.json'), report);
  return report;
}

export function makeBlindPacket(scenes, records) {
  const pairs = [], mapping = [];
  for (const scene of scenes) {
    const repeats = [...new Set(records.filter(r => r.sceneId === scene.id).map(r => r.repeat))];
    for (const repeat of repeats) {
      const pair = records.filter(r => r.sceneId === scene.id && r.repeat === repeat && r.status === 'complete');
      if (pair.length !== 2 || new Set(pair.map(r => r.arm)).size !== 2) continue;
      if (randomInt(2)) pair.reverse();
      const pairId = randomUUID();
      pairs.push({ pairId, title: scene.title, outline: scene.outline, facts: scene.facts, targetStyle: scene.styleGuide,
        requiredChanges: scene.requiredChanges, forbiddenChanges: scene.forbiddenChanges,
        drafts: pair.map((r, index) => {
          const label = index === 0 ? 'A' : 'B';
          mapping.push({ pairId, label, recordId: r.id, arm: r.arm });
          return { label, content: r.content };
        }) });
    }
  }
  return { packet: { instructions: '先逐项核对事实，再评价自然度、人物声线、推进。未证实项标 unknown。不要猜模型或写作组别。', pairs }, mapping };
}

export function validateReview(scene, content, review) {
  const errors = [];
  if (!review.reviewer?.trim()) errors.push('Missing reviewer');
  for (const fact of scene.facts) {
    const entries = (review.facts ?? []).filter(f => f.id === fact.id);
    if (entries.length !== 1) { errors.push(`Missing/duplicate fact: ${fact.id}`); continue; }
    const item = entries[0];
    if (!['supported', 'violated', 'unknown'].includes(item.verdict)) errors.push(`Invalid verdict: ${fact.id}`);
    if (item.verdict !== 'unknown' && (!item.quote?.trim() || !content.includes(item.quote))) errors.push(`Ungrounded quote: ${fact.id}`);
  }
  if ((review.facts ?? []).some(f => !scene.facts.some(s => s.id === f.id))) errors.push('Unknown fact id');
  for (const dimension of ['naturalness', 'voice', 'progression']) {
    const score = review.scores?.[dimension];
    if (!Number.isInteger(score) || score < 1 || score > 5) errors.push(`Invalid score: ${dimension}`);
  }
  return errors;
}
