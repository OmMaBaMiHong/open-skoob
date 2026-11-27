import { expect, it } from 'vitest';
import type { ChatMessageRecord, ChatSessionRecord } from '@skoob/core/db';
import { withSimulationMaterial } from './material.js';

const session = { id: 1, uid: 'round:old', bookId: 'book', stage: 'chapter_write', chapter: 3, runId: 'old' } as ChatSessionRecord;
const message = { id: 4, seq: 2, sessionId: 1, senderKind: 'agent', senderName: '甲', senderRef: '甲',
  content: '我留下。', action: 'create_post', round: 0, meta: {}, createdAt: '2026-10-15T10:00:00Z' } as ChatMessageRecord;

it('recovers legacy dialogue/person/chapter/source without persisting or inventing scene facts', () => {
  const projected = withSimulationMaterial(session, message);
  expect(projected.meta.material).toMatchObject({ character: { name: '甲' }, scene: {}, beats: [{ kind: 'dialogue', text: '我留下。' }],
    source: { bookId: 'book', chapter: 3, runId: 'old', messageId: 4, sequence: 2, round: 0, recordedAt: message.createdAt } });
  expect((projected.meta.material as { purpose?: string }).purpose).toBeUndefined();
  expect(message.meta).toEqual({});
  expect(withSimulationMaterial(session, projected)).toEqual(projected);
});

it('keeps new annotations intact while adding the real database anchors', () => {
  const projected = withSimulationMaterial(session, { ...message, senderRef: 'uid', meta: { generalMessageId: 'original', material: {
    scene: { time: '夜', location: '门口' }, purpose: '等同伴', beats: [{ kind: 'action', text: '坐在台阶上。' }],
    source: { platform: 'twitter' },
  } } });
  expect(projected.meta).toMatchObject({ generalMessageId: 'original', material: { character: { uid: 'uid' },
    scene: { time: '夜', location: '门口' }, purpose: '等同伴', source: { messageId: 4, platform: 'twitter', chapter: 3 },
    beats: [{ kind: 'action', text: '坐在台阶上。' }, { kind: 'dialogue', text: '我留下。' }] } });
});

it('leaves director/system instructions out of character performance', () => {
  for (const senderKind of ['user', 'system'] as const) {
    const input = { ...message, senderKind };
    expect(withSimulationMaterial(session, input)).toBe(input);
  }
});

it('recovers explicit legacy annotations at query time while leaving unknowns empty', () => {
  const input = { ...message, meta: { scene: { location: '桥头' }, purpose: '等同伴', beats: [{ kind: 'action', text: '倚着栏杆。' }] } };
  const result = withSimulationMaterial(session, input);
  expect(result.meta.material).toMatchObject({ scene: { location: '桥头' }, purpose: '等同伴',
    beats: [{ kind: 'action', text: '倚着栏杆。' }, { kind: 'dialogue', text: '我留下。' }] });
  expect((result.meta.material as { scene: { time?: string } }).scene.time).toBeUndefined();
  expect(input.meta).not.toHaveProperty('material');
});
