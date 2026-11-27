import { lazy, Suspense, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { ArrowUpRight } from 'lucide-react';
import { prefersReducedMotion } from '../../hooks/use-reduced-motion';
import { SITE_CASES, type SiteCaseId } from './site-content';
import { WorkObject } from './WorkObjects';

const ShowcaseLight = lazy(() => import('./ShowcaseLight'));
const DURATIONS = [6500, 6500, 10000, 6500, 10000];

export function WorkShowcase({ active, setActive, onOpen, suspended = false, afterStage }: { active: number; setActive: (index: number) => void; onOpen: (id: SiteCaseId) => void; suspended?: boolean; afterStage?: ReactNode }) {
  const [reducedMotion, setReducedMotion] = useState(prefersReducedMotion);
  const [visible, setVisible] = useState(true);
  const region = useRef<HTMLDivElement>(null);
  const current = SITE_CASES[active];
  const running = visible && !reducedMotion && !suspended;

  useEffect(() => {
    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    const change = () => setReducedMotion(media.matches);
    media.addEventListener('change', change);
    let inView = true;
    const updateVisibility = () => setVisible(inView && !document.hidden);
    const observer = new IntersectionObserver(([entry]) => { inView = entry.isIntersecting; updateVisibility(); });
    if (region.current) observer.observe(region.current);
    document.addEventListener('visibilitychange', updateVisibility);
    return () => { observer.disconnect(); media.removeEventListener('change', change); document.removeEventListener('visibilitychange', updateVisibility); };
  }, []);

  useEffect(() => {
    if (!running) return;
    const timer = window.setTimeout(() => setActive((active + 1) % SITE_CASES.length), DURATIONS[active]);
    return () => window.clearTimeout(timer);
  }, [active, running, setActive]);

  return <div ref={region} className="sw-showcase" data-active-case={current.id} data-autoplay={running} style={{ '--case-color': current.color, '--slide-duration': `${DURATIONS[active]}ms` } as CSSProperties}>
    {visible && !reducedMotion && !suspended && <Suspense fallback={null}><ShowcaseLight color={current.color} /></Suspense>}
    <div className="sw-stage">
      <div className="sw-stage-label" aria-hidden="true"><span>SKOOB ORIGINALS & RESOURCES</span><span>0{active + 1} / 05</span></div>
      <div className="sw-stage-plinth" aria-hidden="true" />
      <div className="sw-stage-scene">
        {SITE_CASES.map((work, index) => {
          const offset = ((index - active + 7) % 5) - 2;
          return <div className={`sw-stage-object sw-stage-object-${work.id}`} data-position={offset} aria-hidden={index !== active} key={work.id}><div className="sw-object-float" onClick={() => setActive(index)}><WorkObject id={work.id} playing={index === active && running} /></div></div>;
        })}
      </div>
    </div>
    <div className="sw-stage-detail">
      <div><small>{current.category}</small><strong>{current.title}</strong></div><button type="button" className="sw-round-button" onClick={() => onOpen(current.id)} aria-label={`查看${current.title}`}><ArrowUpRight size={22} /></button>
    </div>
    {afterStage}
  </div>;
}
