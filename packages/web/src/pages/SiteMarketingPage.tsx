import { useEffect, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { ArrowRight, ArrowUpRight, BookOpen, ChevronDown, Puzzle, X } from 'lucide-react';
import { FishAvatar } from '../components/simulation/FishAvatar';
import { SkoobLogo } from '../components/SkoobLogo';
import { WebsiteHeader, WebsiteFooter } from '../components/site/WebsiteLayout';
import { RewardAnnouncement } from '../components/RewardAnnouncement';
import { WorkShowcase } from '../components/site/WorkShowcase';
import { ScriptObject } from '../components/site/WorkObjects';
import { NOVEL, SITE_CASES, SITE_FAQS, SITE_MEDIA, type SiteCaseId } from '../components/site/site-content';
import { createResourceHref } from '../lib/create-resources';
import { CLIENT_DOWNLOAD_URL, isPlatformWebsite, LOCAL_CLIENT_URL } from '../lib/platform-mode';
import { GrowthPath, ShortDramaSpotlight } from '../components/site/HomepageEvidence';
import { PlatformAlmanac } from '../components/site/PlatformAlmanac';
import { FeaturedBookGraph } from '../components/site/FeaturedBookGraph';
import { IpEcosystem } from '../components/site/IpEcosystem';
import '../styles/site-marketing.css';
import '../styles/site-marketing-evidence.css';
import '../styles/site-marketing-ecosystem.css';

function WorkDialog({ id, onClose }: { id: SiteCaseId; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const work = SITE_CASES.find(item => item.id === id)!;
  const isVideo = id === 'drama' || id === 'video';
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { dialog?.close(); document.body.style.overflow = previous; };
  }, []);
  return <dialog ref={ref} className={`sw-dialog ${isVideo ? 'sw-dialog-film' : ''}`} aria-labelledby="sw-dialog-title" onCancel={onClose} onClose={onClose} onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="sw-dialog-inner"><header><div><small>{work.category}</small><h2 id="sw-dialog-title">{work.title}</h2></div><button type="button" className="sw-round-button" aria-label="关闭作品" onClick={onClose} autoFocus><X size={22} /></button></header>
      {isPlatformWebsite && id === 'video' ? <div className="sw-external-film">
        <img src={SITE_MEDIA.sintelPoster} alt="Sintel 动画片段" width={480} height={360} />
        <a className="sw-text-link" href="https://www.sintel.org/" target="_blank" rel="noreferrer">在 Blender 官方站观看 <ArrowUpRight size={16} /></a>
        <p className="sw-film-credit">Sintel · Blender Foundation · CC BY 3.0</p>
      </div> : isVideo ? <><video controls autoPlay playsInline preload="metadata" poster={id === 'drama' ? SITE_MEDIA.dramaDetail : SITE_MEDIA.sintelPoster} src={id === 'drama' ? SITE_MEDIA.drama : SITE_MEDIA.sintelVideo} />{id === 'video' && <p className="sw-film-credit">Sintel · <a href="https://www.sintel.org/" target="_blank" rel="noreferrer">Blender Foundation</a> · <a href="https://creativecommons.org/licenses/by/3.0/" target="_blank" rel="noreferrer">CC BY 3.0</a></p>}</> : id === 'novel' ? <div className="sw-reading"><small>第一章</small><h3>{NOVEL.chapter}</h3>{NOVEL.excerpt.map(line => <p key={line}>{line}</p>)}<footer>正文节选</footer>{isPlatformWebsite ? <a href={CLIENT_DOWNLOAD_URL} download>下载客户端 <ArrowUpRight size={16} /></a> : <Link to="/workbench">走进小说工作台 <ArrowUpRight size={16} /></Link>}</div> : id === 'screenplay' ? <div className="sw-script-detail"><ScriptObject /><div><h3>让故事，变得可拍。</h3><p>从角色关系到分集策划，再到场次、动作与对白。</p><p>《恐怖邮差 · 漫剧版》<br />角色：赵客、齐亮、王麻子</p>{isPlatformWebsite ? <a className="sw-text-link" href={CLIENT_DOWNLOAD_URL} download>下载客户端 <ArrowUpRight size={16} /></a> : <Link className="sw-text-link" to="/screenplays">探索剧本创作 <ArrowUpRight size={16} /></Link>}</div></div> : <div className="sw-comic-detail"><img src={SITE_MEDIA.palace} alt="宦宠故事提案封面" /><div><small>天魔脑洞 · 故事提案</small><h3>六宫假账，<br />从缺失的半页开始。</h3><p>司礼监封库核账，宫钥领用簿少了半页。末席内账宦官沈砚补出缺页，却发现香烛银与三道宫门背后的秘密。</p><Link className="sw-text-link" to={createResourceHref('hot')}>寻找下一个故事 <ArrowUpRight size={16} /></Link></div></div>}
    </div>
  </dialog>;
}

function ClientDialog({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  return <dialog ref={ref} className="sw-dialog sw-client-dialog" onCancel={onClose} onClose={onClose} aria-labelledby="sw-client-title" onClick={e => { if (e.target === e.currentTarget) onClose(); }}><div className="sw-dialog-inner"><header><SkoobLogo /><button type="button" className="sw-round-button" aria-label="关闭工作台入口" onClick={onClose} autoFocus><X size={20} /></button></header><h2 id="sw-client-title">把创作室，<br />带回你的电脑。</h2><p>选择适合自己的使用方式。</p><Link className="sw-download-option" to="/create"><ArrowRight size={24} /><span><strong>打开网页工作台</strong><small>直接在浏览器使用 · 服务器执行</small></span><ArrowUpRight size={20} /></Link><a className="sw-download-option" href={LOCAL_CLIENT_URL}><ArrowRight size={24} /><span><strong>打开本地客户端</strong><small>本地运行 · 官网资源</small></span><ArrowUpRight size={20} /></a><a className="sw-download-option" href={CLIENT_DOWNLOAD_URL} download><BookOpen size={24} /><span><strong>客户端与插件</strong><small>安装与使用说明</small></span><ArrowUpRight size={20} /></a><a className="sw-download-option" href="https://github.com/OmMaBaMiHong/skoob-dsh/releases" target="_blank" rel="noreferrer"><Puzzle size={24} /><span><strong>DSH 插件版</strong><small>开源内核 · GitHub Release 下载</small></span><ArrowUpRight size={20} /></a><Link className="sw-download-option" to="/site/docs/user-guide"><BookOpen size={24} /><span><strong>阅读使用指南</strong><small>登录、模型与创作流程</small></span><ArrowUpRight size={20} /></Link></div></dialog>;
}

export function SiteMarketingPage() {
  const [selected, setSelected] = useState<SiteCaseId | null>(null);
  const [clientOpen, setClientOpen] = useState(false);
  const [active, setActive] = useState(1);
  const hero = useRef<HTMLElement>(null);
  useEffect(() => {
    const region = hero.current;
    const copy = region?.querySelector<HTMLElement>('.sw-hero-copy');
    const plinth = region?.querySelector<HTMLElement>('.sw-stage-plinth');
    if (!region || !copy || !plinth) return;
    const align = () => copy.style.setProperty('--shelf-level', (plinth.getBoundingClientRect().bottom - copy.getBoundingClientRect().top - 15) + 'px');
    const observer = new ResizeObserver(align);
    observer.observe(region);
    observer.observe(copy);
    return () => observer.disconnect();
  }, []);
  const [filmPlaying, setFilmPlaying] = useState(false);
  const { hash } = useLocation();
  useEffect(() => {
    if (hash) document.getElementById(hash.slice(1))?.scrollIntoView();
  }, [hash]);
  useEffect(() => {
    const title = document.title;
    document.title = '焚诀 Skoob — 让想象成为作品';
    return () => { document.title = title; };
  }, []);
  const openClient = () => setClientOpen(true);
  return <div className="sw-home">
    <a className="sw-skip-link" href="#sw-main">跳到主要内容</a>
    <WebsiteHeader />
    <RewardAnnouncement />
    <main id="sw-main">
      <section ref={hero} className="sw-hero sw-evidence-hero" aria-labelledby="sw-hero-heading" onPointerMove={event => {
        if (event.pointerType === 'touch' || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
        const el = event.currentTarget, bounds = el.getBoundingClientRect();
        el.style.setProperty('--look-x', ((event.clientX - bounds.left) / bounds.width - .5) * 6 + 'deg');
        el.style.setProperty('--look-y', ((event.clientY - bounds.top) / bounds.height - .5) * -4 + 'deg');
      }} onPointerLeave={event => {
        event.currentTarget.style.removeProperty('--look-x'); event.currentTarget.style.removeProperty('--look-y');
      }}>
        <div className="sw-hero-copy">
          <h1 id="sw-hero-heading" className="sw-poster-title"><img src="/site/works/distillation-heading.svg" alt="焚诀已经帮你蒸馏2800万" /></h1>
          <PlatformAlmanac active={active} choose={id => setActive(SITE_CASES.findIndex(work => work.id === id))} nextWork={() => setActive((active + 1) % SITE_CASES.length)} />
          <nav className="sw-fish-actions" aria-label="首页入口">
            <a href="#works"><FishAvatar character="claude" variant="pet" still /><span>探索作品 ↗</span></a>
            {isPlatformWebsite
              ? <a href={CLIENT_DOWNLOAD_URL} download><FishAvatar character="liang" variant="pet" still /><span>下载客户端 ↓</span></a>
              : <button type="button" onClick={openClient}><FishAvatar character="liang" variant="pet" still /><span>打开工作台 ↗</span></button>}
          </nav>
        </div>
        <WorkShowcase active={active} setActive={setActive} onOpen={setSelected} suspended={selected !== null || clientOpen || filmPlaying} afterStage={<GrowthPath />} />
      </section>
      <div className="sw-manifesto sw-evidence-menu">
        <a href="#capabilities">小说连载与改编</a><i aria-hidden="true">↗</i>
        <a href="#works">短剧与版权分发</a><i aria-hidden="true">↗</i>
        <a href="#bot-world">作品知识图谱</a>
      </div>
      <IpEcosystem />
      <ShortDramaSpotlight onActiveChange={setFilmPlaying} />
      <FeaturedBookGraph />
      <div className="sw-assets-row"><span>已有作品，继续在这里。</span>{!isPlatformWebsite && <Link to="/library">我的云端资产 <ArrowUpRight size={16} /></Link>}<Link to="/site/docs/user-guide">创作使用指南 <ArrowUpRight size={16} /></Link></div>
      <section className="sw-section sw-faq"><h2>开始前，你可能想知道</h2><div>{SITE_FAQS.map(([question, answer]) => <details key={question}><summary>{question}<ChevronDown size={18} /></summary><p>{answer}</p></details>)}</div></section>
    </main>
    <WebsiteFooter />
    {selected && <WorkDialog id={selected} onClose={() => setSelected(null)} />}
    {clientOpen && <ClientDialog onClose={() => setClientOpen(false)} />}
  </div>;
}
