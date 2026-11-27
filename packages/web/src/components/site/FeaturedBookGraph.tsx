import { companions, companionKeys, companionActions, FishAvatar, type Companion, type CompanionAction } from '../simulation/FishAvatar';
import { useEffect, useRef, useState } from 'react';
import { ArrowUpRight } from 'lucide-react';
import { Link } from 'react-router-dom';
import { knowledgeGraphLink } from '../../lib/knowledge-graph-link';

const graph = new URL(knowledgeGraphLink('general-fbf2be7f61621d07f652614a92bdd778fbbcac23'));
const graphPath = graph.pathname + graph.search;
const conversation = 'https://skoob.cc/conversation/我在神秘复苏里抢剧本';

function WorkbenchBotPreview({ onTalk }: { onTalk?: () => void }) {
  const stage = useRef<HTMLDivElement>(null);
  const fish = useRef<HTMLButtonElement>(null);
  const [character, setCharacter] = useState<Companion>('whale');
  const [action, setAction] = useState<CompanionAction>('waving');
  const companion = companions[character];
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!stage.current) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) {
        setVisible(true);
        observer.disconnect();
      }
    }, { threshold: .35 });
    observer.observe(stage.current);
    return () => observer.disconnect();
  }, []);

  const replay = () => {
    setVisible(true);
    for (const animation of fish.current?.getAnimations() ?? []) {
      animation.currentTime = 0;
      animation.play();
    }
  };
  return <>
    <div ref={stage} className="sw-bot-stage">
      <img className="sw-bot-workbench" src="/site/bot/conversation.webp" width="1500" height="744"
        alt="《我在神秘复苏里抢剧本》的仿真剧场工作台，左侧是角色，中间是六师对话，右侧是创作资料。" loading="lazy" />
      <button type="button" className="sw-bot-avatar" aria-label={'唤出' + companion.label} onClick={replay}>
        <FishAvatar character={character} />
      </button>
      {visible && <button key={character} ref={fish} type="button" className="sw-bot-fish"
        aria-label={onTalk ? '与' + companion.label + '交流' : '切换' + companion.label + '的动作'}
        onClick={onTalk ?? (() => {
          const next = (companionActions.findIndex(item => item.id === action) + 1) % companionActions.length;
          setAction(companionActions[next].id);
        })}>
        <FishAvatar character={character} variant="pet" action={action} />
      </button>}
    </div>
    <div className="sw-companion-controls">
      <div className="sw-companion-picker" role="group" aria-label="选择桌宠">
        {companionKeys.map(key => <button key={key} type="button" title={companions[key].label}
          aria-label={companions[key].label} aria-pressed={key === character}
          onClick={() => { setCharacter(key); setAction('waving'); replay(); }}>
          <FishAvatar character={key} still />
        </button>)}
      </div>
      <div className="sw-companion-detail">
        <a href={companion.source} target="_blank" rel="noreferrer" title={'来源 · ' + companion.credit}>
          {companion.label}<ArrowUpRight size={12} />
        </a>
        <div role="group" aria-label="选择动作">{companionActions.map(item => <button type="button" key={item.id}
          aria-pressed={item.id === action} onClick={() => { setVisible(true); setAction(item.id); }}>{item.label}</button>)}</div>
      </div>
    </div>
  </>;
}

export function FeaturedBookGraph() {
  return <section id="bot-world" className="sw-section sw-featured-graph" aria-label="作品图谱与仿真剧场">
    <div className="sw-book-world">
      <article>
        <header><small>作品知识图谱</small><h2>仙子，求你别再从书里出来了</h2>
          <Link to={graphPath} aria-label="打开仙子完整图谱" title="打开完整图谱"><ArrowUpRight size={19} /></Link></header>
        <div className="sw-graph-window"><iframe loading="lazy" title="仙子，求你别再从书里出来了 · 完整交互图谱" src={graphPath + '&embed=1'} /></div>
      </article>
      <article>
        <header><small>仿真剧场</small><h2>我在神秘复苏里抢剧本</h2>
          <a href={conversation} target="_blank" rel="noreferrer" aria-label="打开神秘复苏聊天工作台" title="打开聊天工作台"><ArrowUpRight size={19} /></a></header>
        <WorkbenchBotPreview />
      </article>
    </div>
  </section>;
}
