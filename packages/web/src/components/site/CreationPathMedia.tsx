import { Stack } from '@astryxdesign/core/Stack';
import type { Channel, PathWork } from './creation-paths';
import { BookCover } from '../BookCover';
import { SITE_MEDIA } from './site-content';
import { ShortDramaPlayer } from './ShortDramaPlayer';
import plate110 from '../../assets/fallback-covers/110.webp';
import plate114 from '../../assets/fallback-covers/114.webp';
import plate231 from '../../assets/fallback-covers/231.webp';
import plate238 from '../../assets/fallback-covers/238.webp';
import plate98 from '../../assets/fallback-covers/98.webp';

const plates = { '110': plate110, '114': plate114, '231': plate231, '238': plate238, '98': plate98 };

export function channelTitle(work: PathWork, channel: Channel) {
  switch (channel) {
    case 'read': return work.title;
    case 'text': return work.title + ' · 分场';
    case 'drama': return '仙子 · 短剧样片';
    case 'video': return '仙子 · 镜头节选';
    case 'comic': return '宦宠 · 提案样张';
    case 'ip': return work.title + ' · 角色台';
  }
}

export function PathArtwork({ work, channel }: { work: PathWork; channel?: Channel }) {
  const medium = channel ?? work.kind;
  const plate = work.plate && plates[work.plate];
  if (medium === 'script' || medium === 'text') {
    return <i className="sw-path-mini paper" aria-hidden="true">剧 本</i>;
  }
  if (medium === 'video' || medium === 'drama') {
    return <i className="sw-path-mini still" aria-hidden="true">
      <img src={medium === 'drama' ? SITE_MEDIA.dramaPoster : SITE_MEDIA.dramaDetail} alt="" />▶
    </i>;
  }
  if (medium === 'boards' || medium === 'comic') {
    return <i className="sw-path-mini frames" aria-hidden="true"><img src={SITE_MEDIA.palace} alt="" /></i>;
  }
  if (medium === 'ip') {
    return <i className="sw-path-mini radio" aria-hidden="true"><img src={plate} alt="" />▂▅▃▆</i>;
  }
  return <BookCover className="sw-path-mini book" fallbackSrc={plate} title={work.title} alt="" />;
}

export function PathPreview({ work, channel }: { work: PathWork; channel: Channel }) {
  if (channel === 'drama' || channel === 'video') {
    return <Stack as="aside" direction="horizontal" align="center" gap={3} className="sw-path-preview" aria-label="短剧样片">
      <ShortDramaPlayer poster={channel === 'drama' ? SITE_MEDIA.dramaPoster : SITE_MEDIA.dramaDetail} />
      <Stack gap={1}><b>仙子，求你别再从书里出来了</b><small>平台制作样片 · 7 个镜头 · 约 60 秒</small></Stack>
    </Stack>;
  }
  if (channel === 'text') {
    return <Stack as="aside" direction="horizontal" align="center" gap={3} className="sw-path-preview" aria-label="剧本分场样页">
      <PathArtwork work={work} channel="text" />
      <Stack gap={1}><b>{work.title}</b><small>场 03　内景 · 夜 · 末班车</small>
        <p>司机看了一眼空座。车窗上，却映着两个乘客。</p><p>乘客　「昨天也停在这里吗？」</p><small>分场格式示例</small></Stack>
    </Stack>;
  }
  return null;
}
