import { useLayoutEffect, useRef, useState } from 'react';
import type { Channel, SourceId } from './creation-paths';

type Line = { stage: number; channel?: Channel; d: string; endX: number; endY: number; bead: boolean };

function measureLines(map: HTMLElement) {
  const bounds = map.getBoundingClientRect();
  const root = map.querySelector('[data-source][aria-pressed="true"]')?.getBoundingClientRect();
  if (!root) return [];
  const lines: Line[] = [];
  map.querySelectorAll<HTMLElement>('[data-path-row]').forEach((row, i) => {
    const stage = row.querySelector('[data-stage]')!.getBoundingClientRect();
    const x = root.right - bounds.left, y = root.top + root.height / 2 - bounds.top;
    const endX = stage.left - bounds.left, endY = stage.top + stage.height / 2 - bounds.top;
    const dx = endX - x;
    lines.push({ stage: i, endX, endY, bead: true, d: `M${x} ${y} C${x + dx * .46} ${y} ${x + dx * .56} ${endY} ${endX} ${endY}` });
    const terminals = row.querySelectorAll<HTMLElement>('[data-edge]');
    const start = stage.right - bounds.left - 1;
    const top = row.getBoundingClientRect().top - bounds.top;
    terminals.forEach((cell, j) => {
      const box = cell.getBoundingClientRect();
      const X = box.left - bounds.left + 1, Y = box.top - bounds.top + 2;
      const lane = top + 2 + j * 3;
      const bend = start + Math.min(9, (X - start) / 4);
      const straight = Math.min(bend + 16, X);
      const d = `M${start} ${endY} C${bend} ${endY} ${bend} ${lane} ${straight} ${lane} H${Math.max(straight, X - 10)} Q${X} ${lane} ${X} ${Y}`;
      lines.push({ stage: i, channel: cell.dataset.edge as Channel, d, endX: X, endY: Y, bead: j === i % terminals.length });
    });
  });
  return lines;
}

export function CreationPathLines({ source, stage, channel, onChoose }: {
  source: SourceId; stage: number | null; channel: Channel | null;
  onChoose: (stage: number, channel: Channel | null) => void;
}) {
  const [lines, setLines] = useState<Line[]>([]);
  const overlay = useRef<SVGSVGElement>(null);
  useLayoutEffect(() => {
    const svg = overlay.current;
    const el = svg?.parentElement;
    if (!el) return;
    const measure = () => setLines(svg?.clientWidth ? measureLines(el) : []);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    el.querySelectorAll('[data-stage], [data-edge], [data-source], [data-path-row]').forEach(node => observer.observe(node));
    return () => observer.disconnect();
  }, [source]);
  return <svg ref={overlay} className="sw-path-lines" aria-hidden="true">
    {lines.map(line => {
      const active = (stage === null || line.stage === stage) && (!line.channel || channel === null || line.channel === channel);
      return <g key={line.stage + (line.channel || '-root')} data-branch={line.stage} data-tone={line.channel} opacity={active ? 1 : .24}>
        <path d={line.d} className="sw-path-ink" />
        {line.channel && <circle cx={line.endX} cy={line.endY} r="1.8" />}
        {active && (line.bead || channel === line.channel) && <circle className="sw-path-bead" r="2.4">
          <animateMotion path={line.d} dur="4.8s" begin={`-${line.stage + (line.channel ? .6 : 0)}s`} repeatCount="indefinite" />
        </circle>}
        <path d={line.d} className="sw-path-hit" onClick={() => onChoose(line.stage, line.channel ?? null)} />
      </g>;
    })}
  </svg>;
}
