import { SITE_MEDIA } from './site-content';

export function ShortDramaPlayer({ poster, onActiveChange }: {
  poster: string; onActiveChange?: (active: boolean) => void;
}) {
  return <video controls playsInline preload="none" src={SITE_MEDIA.drama} poster={poster}
    aria-label="仙子，求你别再从书里出来了 · 制作片段"
    onPlay={() => onActiveChange?.(true)} onPause={() => onActiveChange?.(false)} onEnded={() => onActiveChange?.(false)} />;
}
