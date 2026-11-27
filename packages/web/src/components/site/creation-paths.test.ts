import { describe, expect, it } from 'vitest';
import { allPaths, describeSelection, sources, sumRevenue, type SourceId } from './creation-paths';

describe('作品衍生轨迹的收益口径', () => {
  it.each([
    ['book', '¥708,600', 12], ['idea', '¥74,600', 11], ['script', '¥39,000', 6],
  ] as const)('%s 起点的每条有效链路仅计一次', (id: SourceId, total, edgeCount) => {
    const { stages, channels } = sources[id];
    expect(describeSelection(id, allPaths).total).toBe(total);
    expect(stages.flatMap(stage => Object.keys(stage.edges))).toHaveLength(edgeCount);
    const channelsTotal = channels.reduce((sum, channel) => {
      const { primary, secondary } = sumRevenue(stages, channel);
      return sum + primary + secondary;
    }, 0);
    const fromStages = sumRevenue(stages);
    expect(channelsTotal).toBe(fromStages.primary + fromStages.secondary);
  });

  it('保留原作改编的方向、渠道和单线分账', () => {
    expect(describeSelection('book', { stage: 0, channel: null }).total).toBe('¥256,200');
    expect(describeSelection('book', { stage: null, channel: 'read' }).total).toBe('¥202,400');
    expect(describeSelection('book', { stage: 0, channel: 'drama' })).toMatchObject({
      title: '同人续写 → 短剧改编', total: '¥123,600', detail: '播放分账 ¥84,600　＋　改编授权 ¥39,000',
    });
    expect(sumRevenue(sources.book.stages, 'ip').audience).toBe(220000);
  });

  it('直接做分镜只通往短剧、漫剧和短视频', () => {
    expect(Object.keys(sources.idea.stages[2]!.edges)).toEqual(['drama', 'comic', 'video']);
  });
});
