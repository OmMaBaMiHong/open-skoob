import { Stack } from '@astryxdesign/core/Stack';
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { Button } from '../ui/Button';
import { PathArtwork, PathPreview, channelTitle } from './CreationPathMedia';
import { CreationPathLines } from './CreationPathLines';
import {
  allPaths, channels, describeSelection, sources, sumRevenue,
  type Channel, type PathSelection, type Revenue, type SourceId,
} from './creation-paths';

const ideas = [sources.idea.caption, '一封信，从明天寄来。', '她能听见失物的梦。'];

function SourcePicker({ selected, onChoose }: { selected: SourceId; onChoose: (source: SourceId) => void }) {
  const [prompt, setPrompt] = useState(0);
  const nav = useRef<HTMLElement>(null);
  useEffect(() => {
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
    const timer = window.setInterval(() => {
      if (!reduced.matches && !document.hidden && !nav.current?.contains(document.activeElement)) {
        setPrompt(index => (index + 1) % ideas.length);
      }
    }, 6800);
    return () => window.clearInterval(timer);
  }, []);
  return <Stack as="nav" direction="vertical" ref={nav} className="sw-path-sources" aria-label="选择创作起点">
    {(Object.keys(sources) as SourceId[]).map(id =>
      <Button key={id} variant="ghost" size="sm" data-source={id} aria-pressed={selected === id}
        aria-controls="sw-path-sheet" onClick={() => onChoose(id)}>
        {id === 'book' ? <img className="sw-path-art" src="/site/works/shenmi-fusu.webp" alt="" /> :
          <i aria-hidden="true" className={'sw-path-art ' + id}>{id === 'idea' && '“'}</i>}
        <b className="sw-path-source-copy"><strong>{sources[id].label}</strong>
          <small>{id === 'idea' ? ideas[prompt] : sources[id].caption}</small>
        </b>
      </Button>)}
  </Stack>;
}

function Amount({ value }: { value: Revenue }) {
  const amount = (value.primary + value.secondary) / 10_000;
  return <b className="sw-path-amount">{amount.toLocaleString('zh-CN', { maximumFractionDigits: 4 })}<i>万元</i></b>;
}

function Production({ value, channel }: { value: Revenue; channel: Channel }) {
  return <small>{value.works} {channels[channel].unit} · {channel === 'ip'
    ? '涨粉 ' + (value.audience / 10_000).toLocaleString('zh-CN') + ' 万'
    : value.audience + ' 人参与'}</small>;
}

export function IpEcosystem() {
  const [sourceId, setSourceId] = useState<SourceId>('book');
  const [selection, setSelection] = useState<PathSelection>(allPaths);
  const source = sources[sourceId];
  const detail = describeSelection(sourceId, selection);
  const hasSelection = selection.stage !== null || selection.channel !== null;
  function choose(stage: number | null, channel: Channel | null) {
    setSelection(previous => previous.stage === stage && previous.channel === channel ? allPaths : { stage, channel });
  }

  return <section id="capabilities" className="sw-section sw-branch-section sw-paths" aria-labelledby="book-path-title">
    <header><h2 id="book-path-title">作品衍生轨迹</h2><small>衍生路径与数据为示例</small></header>
    <section className="sw-path-map" aria-label="从创作起点到衍生收益">
      <SourcePicker selected={sourceId} onChoose={id => { setSourceId(id); setSelection(allPaths); }} />
      <CreationPathLines source={sourceId} stage={selection.stage} channel={selection.channel} onChoose={choose} />
      <article className="sw-path-sheet" id="sw-path-sheet" data-wide={source.channels.length > 3} aria-label={source.label + '的衍生路径'}
        style={{ '--channels': source.channels.length } as CSSProperties}>
        <section className="sw-path-grid sw-path-head" aria-label="各渠道合计">
          <strong>创作节点<small>本方向合计</small></strong>
          {source.channels.map(channel => {
            const value = sumRevenue(source.stages, channel);
            return <Button key={channel} variant="ghost" size="sm" className="sw-path-col" data-tone={channel}
              aria-pressed={selection.stage === null && selection.channel === channel} aria-controls="sw-path-detail"
              onClick={() => choose(null, channel)}>
              {channels[channel].label}<Amount value={value} /><Production value={value} channel={channel} />
            </Button>;
          })}
        </section>
        <ol>{source.stages.map((stage, index) => {
          const dim = selection.stage !== null && selection.stage !== index;
          return <li key={stage.name} className="sw-path-grid sw-path-row" data-path-row="" data-branch={index}>
            <Button variant="ghost" size="sm" className="sw-path-stage" data-stage={index} data-dim={dim}
              aria-pressed={selection.stage === index && selection.channel === null} aria-controls="sw-path-detail"
              onClick={() => choose(index, null)}>
              <PathArtwork work={stage.work} />
              <b className="sw-path-work-title">{stage.work.title}</b>
              <strong>{stage.name}</strong><i className="sw-path-byline">{stage.work.byline}</i>
              <Amount value={sumRevenue([stage])} /><small>{stage.caption}</small>
            </Button>
            {source.channels.map(channel => {
              const edge = stage.edges[channel];
              if (!edge) return <i key={channel} className="sw-path-cell-empty" aria-label="无此路径">—</i>;
              return <Button key={channel} variant="ghost" size="sm" data-tone={channel} data-edge={channel}
                className="sw-path-edge" data-dim={dim || (selection.channel !== null && selection.channel !== channel)}
                aria-pressed={selection.stage === index && selection.channel === channel} aria-controls="sw-path-detail"
                aria-label={stage.name + ' → ' + channels[channel].label + '，' + channelTitle(stage.work, channel) + '，收益 ' + (edge.primary + edge.secondary) + ' 元，查看分账'}
                onClick={() => choose(index, channel)}>
                <PathArtwork work={stage.work} channel={channel} />
                <b className="sw-path-work-title">{channelTitle(stage.work, channel)}</b>
                <em>{channels[channel].label}</em><Amount value={edge} /><Production value={edge} channel={channel} />
              </Button>;
            })}
          </li>;
        })}</ol>
      </article>
    </section>
    <Stack as="footer" direction="horizontal" wrap="wrap" justify="between" className="sw-path-footer"><output id="sw-path-detail" aria-live="polite">
      <b>{detail.title}</b>{detail.label}<strong>{detail.total}</strong><small className="sw-path-note">{detail.detail}</small>
    </output>{hasSelection && <Button variant="ghost" size="sm" onClick={() => setSelection(allPaths)}>查看全部方向 ↺</Button>}
      {selection.stage !== null && selection.channel && <PathPreview key={sourceId + selection.stage + selection.channel}
        work={source.stages[selection.stage]!.work} channel={selection.channel} />}
    </Stack>
  </section>;
}
