import { expect, it } from 'vitest';
import { parseChapterObservation, renderProfileObservationContext, parseChapterProfileChanges } from '../agents/chapter-observation.js';

const prose = '林川来到旧港，发现旧港已经封锁。他取出铜钥匙。';
const observed = `<CHAPTER_OBSERVATIONS_JSON>${JSON.stringify({ entities: [
  { name: '旧港', type: 'Location', facts: [{ description: '已经封锁', quote: '旧港已经封锁' }] },
  { name: '铜钥匙', type: 'Artifact', facts: [{ description: '林川携带', quote: '他取出铜钥匙' }] },
] })}</CHAPTER_OBSERVATIONS_JSON>`;

it('shares all observed entity kinds with exact target profile reads', () => {
  const observation = parseChapterObservation(observed, prose)!;
  expect(observation.entities.map(e => e.type)).toEqual(['Location', 'Artifact']);
  const context = renderProfileObservationContext(observation, [{uid:'a_port',name:'旧港',bio:'开放港口',realm:'不可覆盖'}]);
  expect(context).toContain('a_port');
  const changes = parseChapterProfileChanges(`<PROFILE_CHANGES_JSON>${JSON.stringify([
    {ref:'entity-1',fields:{bio:'旧港已经封锁'},evidence:[{field:'bio',quote:'旧港已经封锁'}]},
    {ref:'entity-2',fields:{bio:'林川携带铜钥匙'},evidence:[{field:'bio',quote:'他取出铜钥匙'}]},
  ])}</PROFILE_CHANGES_JSON>`, observation, [{uid:'a_port',name:'旧港',bio:'开放港口',realm:'不可覆盖'}], prose);
  expect(changes).toMatchObject([{uid:'a_port',name:'旧港',fields:{bio:'旧港已经封锁'}},{name:'铜钥匙',fields:{bio:'林川携带铜钥匙'}}]);
  expect(changes?.[1]?.uid).toBeUndefined();
});

it('distinguishes an explicit empty delta from a missing legacy result', () => {
  const observation = parseChapterObservation(observed, prose)!;
  expect(parseChapterProfileChanges('<PROFILE_CHANGES_JSON>[]</PROFILE_CHANGES_JSON>',observation,[],prose)).toEqual([]);
  expect(parseChapterObservation('=== OBSERVATIONS ===\n旧港封锁',prose)).toBeUndefined();
  expect(parseChapterProfileChanges('legacy settlement',observation,[],prose)).toBeUndefined();
});

it('does not let model supplied identity or unrelated profile fields claim another record', () => {
  const observation = parseChapterObservation(observed,prose)!;
  const raw = `<PROFILE_CHANGES_JSON>${JSON.stringify([{ref:'entity-1',uid:'foreign',fields:{bio:'旧港已经封锁',uid:'foreign',memoryDigest:'erase'},evidence:[{field:'bio',quote:'旧港已经封锁'}]}])}</PROFILE_CHANGES_JSON>`;
  expect(parseChapterProfileChanges(raw,observation,[{uid:'a_port',name:'旧港'}],prose)).toMatchObject([{uid:'a_port',fields:{bio:'旧港已经封锁'}}]);
  expect(parseChapterProfileChanges(raw,observation,[{uid:'a_port',name:'旧港'}],prose)?.[0]?.fields).not.toHaveProperty('memoryDigest');
});

it('retains ambiguity as a recoverable entity error instead of picking a same-name UID', () => {
  const observation = parseChapterObservation(observed,prose)!;
  const raw = '<PROFILE_CHANGES_JSON>[{"ref":"entity-1","fields":{"bio":"封锁"},"evidence":[{"field":"bio","quote":"旧港已经封锁"}]}]</PROFILE_CHANGES_JSON>';
  expect(() => parseChapterProfileChanges(raw,observation,[{uid:'a_1',name:'旧港'},{uid:'a_2',name:'旧港'}],prose)).toThrow('身份');
});

it('requires chapter evidence and never derives profile truth from a state candidate', () => {
  expect(() => parseChapterObservation('<CHAPTER_OBSERVATIONS_JSON>{"entities":[{"name":"旧港","facts":[{"description":"爆炸","quote":"旧港爆炸"}]}]}</CHAPTER_OBSERVATIONS_JSON>',prose)).toThrow('依据');
});
