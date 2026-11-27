import { BookOpen, Layers, MessageSquare, Users } from 'lucide-react';
import { NOVEL, SITE_MEDIA, type SiteCaseId } from './site-content';
import { useEffect, useRef } from 'react';
import { isPlatformWebsite } from '../../lib/platform-mode';

/** Shared media behavior for the hero and the work gallery. No competing audio. */
export function WorkVideo({ src, poster, playing, className = '' }: {
  src: string; poster: string; playing: boolean; className?: string;
}) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const video = ref.current;
    if (!video) return;
    if (playing) void video.play().catch(() => undefined);
    else video.pause();
  }, [playing]);
  return <video ref={ref} className={className} src={src} poster={poster} muted playsInline loop preload="none" aria-hidden="true" />;
}

export function NovelObject() {
  return <div className="sw-novel-object">
    <div className="sw-book-spine">圣约黑巫师<span>SKOOB · NOVEL</span></div>
    <div className="sw-book-cover"><small>一本小说，一个世界。</small><strong>圣约<br />黑巫师</strong><div className="sw-book-emblem" aria-hidden="true">✳</div><div className="sw-novel-earnings"><small>AI写书今日收益</small><strong>¥800</strong><small>示例</small></div><footer>THE COVENANT</footer></div>
    <div className="sw-open-page"><small>第一章</small><h3>{NOVEL.chapter}</h3>{NOVEL.excerpt.map(line => <p key={line}>{line}</p>)}<span className="sw-page-number">001</span></div>
  </div>;
}

export function ScriptObject({ showEarnings = false }: { showEarnings?: boolean } = {}) {
  return <div className="sw-script-object">
    <div className="sw-paper-sheet sw-paper-back" aria-hidden="true" />
    <div className="sw-paper-sheet sw-paper-middle" aria-hidden="true" />
    <div className="sw-paper-sheet sw-paper-front"><span className="sw-paper-clip" aria-hidden="true" /><small>SCREENPLAY / 改编策划</small><h3>恐怖邮差<br /><em>漫剧版</em></h3><p>赵客 · 齐亮 · 王麻子</p>{showEarnings ? <div className="sw-script-earnings"><small>ai小说短剧改编分成</small><strong>¥18万</strong><small>示例</small></div> : <ul><li><Users size={17} />人物与关系</li><li><Layers size={17} />分集与场次</li><li><MessageSquare size={17} />对白与动作</li></ul>}<footer>一个故事，另一种讲法。<span>↗</span></footer></div>
  </div>;
}

export function ScreenObject({ kind, playing }: { kind: 'drama' | 'video'; playing: boolean }) {
  const drama = kind === 'drama';
  return <div className={`sw-screen-object sw-screen-${kind}`}>
    <div className="sw-screen-bezel"><div className="sw-screen-camera" />{isPlatformWebsite && !drama
      ? <img className="sw-screen-still" src={SITE_MEDIA.sintelPoster} alt="" width={480} height={360} />
      : <WorkVideo src={drama ? SITE_MEDIA.drama : SITE_MEDIA.sintelVideo} poster={drama ? SITE_MEDIA.dramaPoster : SITE_MEDIA.sintelPoster} playing={playing} />}<div className="sw-screen-caption"><small>{drama ? '精选片段' : '动画模板'}</small><strong>{drama ? <>仙子，求你别再<br />从书里出来了</> : 'SINTEL'}</strong>{!drama && <span>Blender Foundation · CC BY 3.0</span>}</div></div>
    <div className="sw-screen-base" aria-hidden="true" /><div className="sw-screen-foot" aria-hidden="true" />
  </div>;
}

export function ComicObject() {
  return <div className="sw-tablet-object"><div className="sw-tablet-camera" /><div className="sw-tablet-screen"><img src={SITE_MEDIA.palace} alt="《宦宠》故事提案封面" width={640} height={853} /><div><small>漫剧创作 / 故事提案</small><strong>宦宠</strong><p>一页假账，牵动六宫。</p></div></div><span className="sw-tablet-pencil" aria-hidden="true" /></div>;
}

export function WorkObject({ id, playing = false }: { id: SiteCaseId; playing?: boolean }) {
  if (id === 'novel') return <NovelObject />;
  if (id === 'screenplay') return <ScriptObject showEarnings />;
  if (id === 'comic') return <ComicObject />;
  return <ScreenObject kind={id} playing={playing} />;
}

export function NovelWorkbench() {
  return <div className="sw-laptop"><div className="sw-laptop-lid"><div className="sw-workbench-bar"><img src="/brand/c-book-spark-color.svg" alt="" />焚诀 SKOOB<span>圣约黑巫师</span></div><div className="sw-workbench-body"><aside><BookOpen size={16} /><strong>我的作品</strong><span>世界观</span><span>人物</span><span>大纲</span><b>章节</b></aside><article><small>第一章</small><h3>{NOVEL.chapter}</h3>{NOVEL.excerpt.map(line => <p key={line}>{line}</p>)}<i aria-hidden="true" /></article><div className="sw-workbench-agent"><span>✳</span><strong>小说 Agent</strong><p>设定 · 大纲 · 正文</p><div>让灵感，接着往下写。</div></div></div></div><div className="sw-laptop-base" /></div>;
}
