import { parseArgs } from 'node:util';
import { readFile } from 'node:fs/promises';
import { resolve, join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateReview, writeJson } from './evaluation.mjs';

const { values } = parseArgs({ options: { packet: { type: 'string' }, reviews: { type: 'string' } } });
if (!values.packet || !values.reviews) throw new Error('Usage: review.mjs --packet DIR/blind-HASH.json --reviews DIR/reviews-HASH.json');
const packetPath = resolve(values.packet), dir = dirname(packetPath);
const digest = /^blind-([a-f0-9]{12})\.json$/.exec(basename(packetPath))?.[1];
if (!digest) throw new Error('Invalid packet filename');
const read = async path => JSON.parse(await readFile(path, 'utf8'));
const [packet, mapping, results, reviews, scenes] = await Promise.all([
  read(packetPath), read(join(dir, `key-${digest}.json`)), read(join(dir, 'results.json')),
  read(resolve(values.reviews)), read(join(dirname(fileURLToPath(import.meta.url)), 'scenes.json')),
]);
const groups = { control: [], preflight: [] }, errors = [];
if (!packet.pairs.length) errors.push('No complete pairs to review');
for (const pair of packet.pairs) for (const draft of pair.drafts) {
  const entries = reviews.filter(r => r.pairId === pair.pairId && r.label === draft.label);
  const key = mapping.find(k => k.pairId === pair.pairId && k.label === draft.label);
  const record = results.records.find(r => r.id === key?.recordId);
  const scene = scenes.find(s => s.id === record?.sceneId);
  if (!scene || record.content !== draft.content || entries.length !== 1) { errors.push(`${pair.pairId}/${draft.label}: missing, duplicate or changed sample`); continue; }
  const review = entries[0];
  const problems = validateReview(scene, draft.content, review);
  if (problems.length) { errors.push(...problems.map(p => `${pair.pairId}/${draft.label}: ${p}`)); continue; }
  groups[key.arm].push({ recordId: record.id, reviewer: review.reviewer, facts: review.facts, scores: review.scores,
    factStatus: review.facts.some(f => f.verdict === 'violated') ? 'violated' : review.facts.some(f => f.verdict === 'unknown') ? 'unknown' : 'supported' });
}
if (reviews.length !== packet.pairs.length * 2) errors.push('Review count does not match packet');
if (errors.length) { console.error(JSON.stringify({ status: 'incomplete_review', errors })); process.exitCode = 2; }
else {
  const summary = Object.fromEntries(Object.entries(groups).map(([arm, rows]) => [arm, {
    reviewed: rows.length,
    factsSupported: rows.filter(r => r.factStatus === 'supported').length,
    factsViolated: rows.filter(r => r.factStatus === 'violated').length,
    factsUnknown: rows.filter(r => r.factStatus === 'unknown').length,
    meanScores: Object.fromEntries(['naturalness', 'voice', 'progression'].map(d => [d, rows.length ? rows.reduce((s, r) => s + r.scores[d], 0) / rows.length : null])),
  }]));
  await writeJson(join(dir, `review-summary-${digest}.json`), { warning: 'Small synthetic fixture pilot; reviewer ratings are not detector probabilities or independent human validation.', summary, groups });
  console.log(JSON.stringify(summary));
}
