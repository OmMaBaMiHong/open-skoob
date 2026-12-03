import { useId } from "react";
import type { BookGraphPreview as Preview } from "../../lib/book-graph-preview";

const POSITIONS = [[87,29],[410,31],[480,95],[440,198],[272,213],[101,197],[35,108],[371,140]] as const;
const BACKGROUND_POSITIONS = [[115,28],[296,20],[435,48],[447,104],[406,151],[281,154],[130,145],[96,89]] as const;
const RELATION_LABEL: Record<string, string> = { MENTORS: "师承", OWNS: "持有", HOSTILE_TO: "敌对", ALLIED_WITH: "同盟", LOVES: "情感", KIN_OF: "亲缘" };

/** Static real one-hop network, reused as a card backdrop and in its read-only detail. */
export function BookGraphPreview({ preview, background = false }: { preview: Preview; background?: boolean }) {
  const id = useId().replaceAll(":", "");
  const center = background ? { x: 279, y: 70 } : { x: 256, y: 112 };
  const positions = background ? BACKGROUND_POSITIONS : POSITIONS;
  return <svg className={`book-graph-preview${background ? " is-background" : ""}`} viewBox="0 0 520 238" role="img" aria-label={`${preview.protagonist.label}的关系网，${preview.relationCount}条直接关系，${preview.neighborCount}个关联节点`}>
    <defs><linearGradient id={`preview-line-${id}`}><stop stopColor="var(--graph-preview-start)" /><stop offset="1" stopColor="var(--graph-preview-end)" /></linearGradient></defs>
    {preview.neighbors.map((node, index) => {
      const [x, y] = positions[index]!;
      const edge = preview.edges.find(edge => edge.source === node.id || edge.target === node.id);
      const relation = edge ? RELATION_LABEL[edge.type] : undefined;
      return <g key={`edge:${node.id}`}><path d={`M${center.x} ${center.y} Q${(center.x + x) / 2} ${(center.y + y) / 2 + (index % 2 ? 10 : -9)} ${x} ${y}`} stroke={`url(#preview-line-${id})`} strokeWidth={2} fill="none" />{!background && relation && <text className="book-graph-edge-label" x={(center.x + x) / 2} y={(center.y + y) / 2 - 5} textAnchor="middle">{relation}</text>}</g>;
    })}
    {preview.neighbors.map((node, index) => {
      const [x, y] = positions[index]!;
      const name = node.label.length > 8 ? `${node.label.slice(0, 7)}…` : node.label;
      const width = name.length * 12 + 24;
      return <g key={node.id} transform={`translate(${x} ${y})`}><title>{node.label}</title><rect x={-width / 2} y={-14} width={width} height={28} rx={14} /><circle cx={-width / 2 + 10} r={2.4} /><text x={5} y={4.5} textAnchor="middle">{name}</text></g>;
    })}
    <g className="book-graph-main" transform={`translate(${center.x} ${center.y})`}><rect x={-48} y={-25} width={96} height={50} rx={25} /><text y={-8} textAnchor="middle" className="book-graph-main-label">主角</text><text y={12} textAnchor="middle" className="book-graph-main-name">{preview.protagonist.label}</text></g>
  </svg>;
}
