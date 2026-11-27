import { ShortDramaPlayer } from './ShortDramaPlayer';
import { useId, useState } from 'react';
import { ReadingIncomeGallery } from './ReadingIncomeGallery';
import { SITE_MEDIA } from './site-content';

const GROWTH = [
  { stage: '小说', value: '¥3,000', label: '稿费', tone: 'orange' },
  { stage: '剧本', value: '¥18万', label: '改编分成', tone: 'violet' },
  { stage: '短剧｜漫剧', value: '3万', label: '抖音新增粉丝', tone: 'blue' },
  { stage: 'IP 主播', value: '角色运营 ↗', label: '', tone: 'green' },
] as const;

export function GrowthPath() {
  const pathId = useId();
  return <figure className="sw-growth-path" aria-label="小说到 IP 主播的成长路径">
    <div className="sw-growth-track">
      <svg viewBox="0 0 640 132" preserveAspectRatio="none" aria-hidden="true">
        <path id={pathId} d="M4 124 Q29 126 53 114 T98 110 Q112 114 124 105 T151 100 Q163 106 178 96 T210 91 Q224 96 243 86 T278 80 Q289 85 308 75 T336 72 Q351 83 374 66 T406 61 Q424 68 446 52 T480 47 Q500 57 523 40 T553 34 Q569 41 593 26 T625 11" />
        <path className="sw-growth-arrow" d="m615 11 15-6-3 16z" />
        <circle className="sw-growth-bead" r="5"><animateMotion dur="8s" repeatCount="indefinite"><mpath href={`#${pathId}`} /></animateMotion></circle>
      </svg>
      <ol>{GROWTH.map(({ stage, value, label, tone }) => <li key={stage} data-tone={tone}><span>{stage}</span><strong>{value}</strong>{label && <small>{label}</small>}</li>)}</ol>
    </div>
    <figcaption>作品成长路径示例 <a href="#capabilities">查看单书衍生图 ↓</a></figcaption>
  </figure>;
}

const WATCH_PANELS = [
  ['stats', '短剧数据'], ['reading', '阅读收益'], ['comments', '评论'],
] as const;

export function ShortDramaSpotlight({ onActiveChange }: { onActiveChange: (active: boolean) => void }) {
  const [panel, setPanel] = useState<typeof WATCH_PANELS[number][0]>('reading');
  return <section className="sw-drama-spotlight" id="works" aria-labelledby="sw-spotlight-heading">
    <div className="sw-section">
      <div className="sw-section-heading">
        <div><span className="sw-eyebrow">焚诀制作 / 7 个镜头 · 约 60 秒</span><h2 id="sw-spotlight-heading">仙子，求你别再从书里出来了</h2></div>
        <p>播放项目原片，查看创作者后台参考与评论。</p>
      </div>
      <div className="sw-spotlight-layout">
        <ShortDramaPlayer poster={SITE_MEDIA.dramaDetail} onActiveChange={onActiveChange} />
        <aside className="sw-spotlight-side">
          <div className="sw-spotlight-nav" role="group" aria-label="作品详情">
            {WATCH_PANELS.map(([key, label]) => <button key={key} type="button" aria-pressed={panel === key} onClick={() => setPanel(key)}>{label}</button>)}
          </div>
          {panel === 'stats' && <div className="sw-spotlight-stats">
            <small>创作者后台 · 界面示例</small>
            <h3>AI短剧今日涨粉</h3><strong>3000+</strong>
            <dl><div><dt>作品来源</dt><dd>焚诀项目片段</dd></div><div><dt>制作镜头</dt><dd>7 镜</dd></div></dl>
            <small>涨粉数字为示例。</small>
          </div>}
          {panel === 'reading' && <ReadingIncomeGallery />}
          {panel === 'comments' && <div className="sw-spotlight-comments">
            <h3>评论区 · 交互样例</h3>
            <article><small>镜头 02 · 示例评论</small><p>剑出现在房间里的时候，我才意识到她真的出来了。</p></article>
            <article><small>镜头 05 · 示例评论</small><p>想看他下一句怎么接。</p></article>
          </div>}
        </aside>
      </div>
    </div>
  </section>;
}
