import { expect, it } from 'vitest';
import { setObservationContext, snapshotObservation, restoreObservation } from './observation-context.js';
it('keeps current sources bounded without losing the newest round or base persona', () => {
  const env = { extraObservationContext: 'base persona' };
  for (let round = 0; round < 100; round++) {
    setObservationContext(env, 'shared', `${'x'.repeat(10000)} newest-${round}`);
    setObservationContext(env, 'graph', `graph-${round}`);
  }
  expect(env.extraObservationContext).toContain('base persona');
  expect(env.extraObservationContext).toContain('newest-99');
  expect(env.extraObservationContext).toContain('graph-99');
  expect(env.extraObservationContext).not.toContain('newest-98');
  expect(env.extraObservationContext.length).toBeLessThan(12000);
});

it('deduplicates exact blocks and restores a reusable snapshot after later writes', () => {
  const env = { extraObservationContext: 'persona' };
  setObservationContext(env, 'graph', 'event-one');
  setObservationContext(env, 'shared', 'event-one');
  expect(env.extraObservationContext.match(/event-one/g)).toHaveLength(1);
  const snapshot = snapshotObservation(env);
  setObservationContext(env, 'graph', 'event-two');
  restoreObservation(env, snapshot);
  setObservationContext(env, 'cross', 'event-three');
  expect(env.extraObservationContext).not.toContain('event-two');
  restoreObservation(env, snapshot);
  setObservationContext(env, 'graph', 'event-four');
  expect(env.extraObservationContext).not.toContain('event-three');
});
