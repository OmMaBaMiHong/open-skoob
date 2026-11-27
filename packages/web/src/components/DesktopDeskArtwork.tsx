/** Artwork from the approved 2026-10-05 writing desk. One atlas, shared by all entrypoints. */
export type DeskArtworkKind = "brain" | "template" | "team" | "plot" | "relations" | "rules" | "protagonist" | "antagonist" | "ally";
const CELLS: Record<DeskArtworkKind, readonly [number, number]> = {
  brain: [0, 0], template: [1, 0], team: [2, 0],
  plot: [0, 1], relations: [1, 1], rules: [2, 1],
  protagonist: [0, 2], antagonist: [1, 2], ally: [2, 2],
};
export function DesktopDeskArtwork({ kind, className = "" }: { kind: DeskArtworkKind; className?: string }) {
  const [column, row] = CELLS[kind];
  return <svg className={`desk-artwork ${className}`} viewBox="0 0 512 512" aria-hidden="true" focusable="false">
    <image href="/brand/desk-artwork-20261005.png" x={-column * 512} y={-row * 512} width={1536} height={1536} />
  </svg>;
}
