// The approved website scenario. Amounts are in yuan and do not represent actual settlements.
export const channels = {
  read: { label: '连载阅读', unit: '部连载', split: ['订阅分成', '连载稿费'] },
  text: { label: '独立剧本', unit: '部剧本', split: ['剧本稿酬', '授权收入'] },
  drama: { label: '短剧改编', unit: '部短剧', split: ['播放分账', '改编授权'] },
  comic: { label: '漫剧', unit: '部漫剧', split: ['播放分账', '改编授权'] },
  video: { label: '短视频', unit: '条视频', split: ['播放分账', '内容合作'] },
  ip: { label: 'IP 主播', unit: '位主播', split: ['直播分成', '内容合作'] },
} as const;

export type Channel = keyof typeof channels;
export type SourceId = 'book' | 'idea' | 'script';
export type Revenue = { works: number; audience: number; primary: number; secondary: number };
export type PathWork = {
  title: string;
  byline: string;
  kind: 'book' | 'script' | 'boards';
  plate?: '110' | '231' | '238' | '114' | '98';
};
export type Stage = { work: PathWork; name: string; caption: string; edges: Partial<Record<Channel, Revenue>> };
export type Source = { label: string; caption: string; channels: Channel[]; stages: Stage[] };

// For IP hosts the audience measure counts followers; other channels count participating creators.
function revenue(works: number, audience: number, primary: number, secondary: number): Revenue {
  return { works, audience, primary, secondary };
}

export const sources: Record<SourceId, Source> = {
  book: {
    label: '已有小说', caption: '《神秘复苏》 · 佛前献花', channels: ['read', 'drama', 'ip'],
    stages: [
      {
        work: { title: '我在神秘复苏里抢剧本', byline: '作者未署名', kind: 'book', plate: '110' },
        name: '同人续写', caption: '216 人创作 · 308 部作品',
        edges: {
          read: revenue(308, 216, 62400, 24000),
          drama: revenue(34, 28, 84600, 39000),
          ip: revenue(17, 75400, 31800, 14400),
        },
      },
      {
        work: { title: '雾城典当行', byline: '南窗 著 · 示例', kind: 'book', plate: '231' },
        name: '设定魔改', caption: '138 人创作 · 186 部作品',
        edges: {
          read: revenue(186, 138, 39000, 15300),
          drama: revenue(46, 35, 96700, 53800),
          ip: revenue(11, 42600, 18500, 8700),
        },
      },
      {
        work: { title: '大昌夜访录', byline: '林照 著 · 示例', kind: 'book', plate: '238' },
        name: '纪实改写', caption: '72 人创作 · 94 部作品',
        edges: {
          read: revenue(94, 72, 22500, 8600),
          drama: revenue(15, 12, 36500, 16000),
          ip: revenue(9, 38200, 15700, 6800),
        },
      },
      {
        work: { title: '邮差最后一单', byline: '沉舟 著 · 示例', kind: 'book', plate: '114' },
        name: '角色外传', caption: '60 人创作 · 83 部作品',
        edges: {
          read: revenue(83, 60, 21400, 9200),
          drama: revenue(12, 9, 28700, 14000),
          ip: revenue(15, 63800, 27800, 13200),
        },
      },
    ],
  },
  idea: {
    label: '一句话原创', caption: '末班车，开进了昨天。', channels: ['read', 'text', 'drama', 'comic', 'video'],
    stages: [
      {
        work: { title: '末班车开往昨天', byline: '夏迟 著 · 示例', kind: 'book', plate: '98' },
        name: '写原创小说', caption: '32 人创作 · 46 部小说',
        edges: {
          read: revenue(46, 32, 8400, 3600),
          drama: revenue(4, 3, 6500, 2700),
          comic: revenue(3, 3, 3500, 1700),
          video: revenue(8, 5, 2400, 1200),
        },
      },
      {
        work: { title: '昨天的终点站', byline: '许青 编剧 · 示例', kind: 'script' },
        name: '编写剧本', caption: '18 人创作 · 25 部剧本',
        edges: {
          text: revenue(25, 18, 8600, 4400),
          drama: revenue(6, 5, 7200, 2300),
          comic: revenue(4, 3, 3500, 1500),
          video: revenue(9, 5, 2900, 1100),
        },
      },
      {
        work: { title: '错过的那一站', byline: '未央 · 示例', kind: 'boards' },
        name: '直接做分镜', caption: '12 人制作 · 21 部作品',
        edges: {
          drama: revenue(3, 3, 3300, 1500),
          comic: revenue(5, 4, 2900, 1000),
          video: revenue(13, 8, 3100, 1300),
        },
      },
    ],
  },
  script: {
    label: '已有剧本', caption: '从场次与对白开始', channels: ['drama', 'comic', 'video'],
    stages: [
      {
        work: { title: '门铃响过三次', byline: '岑河 · 示例', kind: 'boards' },
        name: '单场戏分镜', caption: '9 人制作 · 14 部作品',
        edges: {
          drama: revenue(3, 3, 5100, 1700),
          comic: revenue(3, 2, 2800, 1000),
          video: revenue(8, 5, 2300, 900),
        },
      },
      {
        work: { title: '恐怖邮差 · 漫剧版', byline: '编剧未署名', kind: 'script' },
        name: '分集剧本改编', caption: '16 人制作 · 22 部作品',
        edges: {
          drama: revenue(8, 7, 10600, 3200),
          comic: revenue(5, 4, 5100, 1700),
          video: revenue(9, 7, 3400, 1200),
        },
      },
    ],
  },
};

export function sumRevenue(stages: Stage[], channel?: Channel): Revenue {
  const total = revenue(0, 0, 0, 0);
  for (const stage of stages) {
    const entries = channel ? [stage.edges[channel]] : Object.values(stage.edges);
    for (const edge of entries) {
      if (!edge) continue;
      total.works += edge.works;
      total.audience += edge.audience;
      total.primary += edge.primary;
      total.secondary += edge.secondary;
    }
  }
  return total;
}

export type PathSelection = { stage: number | null; channel: Channel | null };
export const allPaths: PathSelection = { stage: null, channel: null };
export const yuan = (value: number) => '¥' + value.toLocaleString('zh-CN');

export function describeSelection(sourceId: SourceId, selection: PathSelection) {
  const source = sources[sourceId];
  const stage = selection.stage === null ? null : source.stages[selection.stage];
  const channel = selection.channel;
  const revenue = sumRevenue(stage ? [stage] : source.stages, channel ?? undefined);
  const total = yuan(revenue.primary + revenue.secondary);
  if (channel) {
    const output = channels[channel];
    return {
      title: stage ? stage.name + ' → ' + output.label : output.label,
      label: stage ? '本线收益' : '渠道收益', total,
      detail: output.split[0] + ' ' + yuan(revenue.primary) + '　＋　' + output.split[1] + ' ' + yuan(revenue.secondary),
    };
  }
  return {
    title: stage?.name ?? (sourceId === 'book' ? '《神秘复苏》' : source.label),
    label: '累计收益', total,
    detail: stage ? '各渠道收益合计' : sourceId === 'book' ? '486 人参与改编' : '各创作方向合计',
  };
}
