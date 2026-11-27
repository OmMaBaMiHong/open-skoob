import type { ReactNode } from "react";
import { DesktopDeskArtwork, type DeskArtworkKind } from "./DesktopDeskArtwork";

/** One title, icon scale and action alignment for the three desktop capabilities. */
export function DesktopCapabilityHeading({ artwork, title, subtitle, action }: {
  artwork: DeskArtworkKind; title: string; subtitle: string; action?: ReactNode;
}) {
  return <header className="desk-capability-heading">
    <DesktopDeskArtwork kind={artwork} />
    <div><h2>{title}</h2><p>{subtitle}</p></div>
    {action}
  </header>;
}
