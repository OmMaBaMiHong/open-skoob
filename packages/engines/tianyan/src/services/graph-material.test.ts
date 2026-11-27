import { expect, it, vi } from 'vitest';
import { GraphBuilderService } from './graph-builder.js';
import { normalizeSimulationMaterial } from '@skoob/engine-contracts';

it('stores complete speech and queryable scene/provenance on the existing SimEvent', async () => {
  const executeWrite = vi.fn(async () => []);
  const executeRead = vi.fn(async (query: string) => query.includes("g:Graph") ? [{ rootId: "root" }] : [{ nodeId: "node", uid: "uid", name: "甲" }]);
  const graph = new GraphBuilderService({ executeRead, executeWrite } as never, {} as never, {} as never);
  const content = '不要开门。'.repeat(150);
  const material = normalizeSimulationMaterial({ scene: { time: '雨夜', location: '仓库' }, purpose: '拖延开门',
    beats: [{ kind: 'action', text: '挡在门前。' }] }, { dialogue: content, character: { uid: 'uid', name: '甲' },
    source: { bookId: 'book', runId: 'run', chapter: 3, round: 0 } });
  await graph.recordAgentActivity({ graphId: 'graph', agentName: '甲', actionType: 'create_post', content, round: 0, material });
  expect(executeWrite).toHaveBeenCalledWith(expect.stringContaining('CREATE (e:SimEvent'), expect.objectContaining({
    content, runId: 'run', agentUid: 'uid', chapter: 3, storyTime: '雨夜', location: '仓库', purpose: '拖延开门' }));
  expect(JSON.parse(executeWrite.mock.calls[0]![1].material)).toMatchObject({ beats: material.beats, source: { graphId: 'graph', runId: 'run' } });
});

it('reads legacy graph events without requiring new fields or fabricating lost text', async () => {
  const executeRead = vi.fn(async () => [{ round: 0, action: 'create_post', content: '旧对白' }]);
  const graph = new GraphBuilderService({ executeRead } as never, {} as never, {} as never);
  const events = await graph.getNodeEvents('graph', '甲');
  expect(events[0]).toMatchObject({ content: '旧对白', material: { scene: {}, character: { name: '甲' },
    beats: [{ kind: 'dialogue', text: '旧对白' }], source: { graphId: 'graph', round: 0 } } });
  expect(executeRead).toHaveBeenCalledTimes(1);
});
