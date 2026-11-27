import { useState } from "react";
import type { CompanionArtwork } from "./companion-preferences";

export function CompanionCover({ name, art, animated = false, onLoad }: {
  name: string;
  art?: CompanionArtwork;
  animated?: boolean;
  onLoad?: () => void;
}) {
  const [failed, setFailed] = useState<string>();
  const src = animated ? art?.image : art?.still;
  const show = src && failed !== src;
  return <span className="bot-cover" data-image={Boolean(show)} aria-hidden="true">
    {show ? <picture>
      {animated && <source media="(prefers-reduced-motion: reduce)" srcSet={art?.still} />}
      <img src={src} alt="" decoding="async" onLoad={onLoad} onError={() => setFailed(src)} />
    </picture> : <span className="bot-cover-initial">{Array.from(name)[0]}</span>}
  </span>;
}

export function CompanionPicture({ art, label, onError, onLoad }: {
  art: CompanionArtwork;
  label: string;
  onError?: () => void;
  onLoad?: () => void;
}) {
  return <picture className="desktop-companion-art">
    <source media="(prefers-reduced-motion: reduce)" srcSet={art.still} />
    <img src={art.image} alt={label} onError={onError} onLoad={onLoad} />
  </picture>;
}
