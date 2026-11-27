import type { ReactNode } from "react";
import { createPortal } from "react-dom";

/** Escape glass/filter stacking contexts while preserving React state and context. */
export function OverlayPortal({ children, enabled = true }: { children: ReactNode; enabled?: boolean }) {
  return enabled ? createPortal(children, document.body) : children;
}
