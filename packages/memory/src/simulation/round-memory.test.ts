import { expect, it } from 'vitest';
import { RoundMemory } from './round-memory.js';

it('reuses zero-model excerpts and restores snapshots without failed rounds', async () => {
  const memory = new RoundMemory(undefined, 60, 6);
  memory.startRound(0, 1, 0);
  memory.record('twitter', 0, [{ agent_name: '林舟', action_type: 'CREATE_POST', action_args: { content: '城门关闭后走水路' } }]);
  const checkpoint = memory.checkpoint();
  await memory.compactPreviousRound(2);
  expect(memory.buildContext(2)).toContain('城门关闭后走水路');
  expect(memory.checkpoint().rounds.get(0)?.compactedSummary).toBeTruthy();
  memory.restore(checkpoint);
  expect(memory.checkpoint().rounds.get(0)?.compactedSummary).toBeUndefined();
  memory.startRound(1, 1, 1);
  memory.restore(checkpoint);
  expect(memory.checkpoint().rounds.has(1)).toBe(false);
});

it('preserves earlier history through repeated deterministic batches', async () => {
  const memory = new RoundMemory();
  for (let round = 0; round < 15; round++) {
    memory.startRound(round, 1, round);
    memory.record('twitter', round, [{ agent_name: '林舟', action_type: 'CREATE_POST', action_args: { content: `事件-${round}` } }]);
    await memory.compactPreviousRound(round);
  }
  expect(memory.buildContext(14)).toContain('事件-0');
  expect(memory.buildContext(14)).toContain('事件-14');
});
