import { forwardRef, useEffect, useRef, type HTMLAttributes } from "react";
import { LiquidGlassRim } from "./LiquidGlassRim";
import "../styles/liquid-surface.css";

/** Shared clear rim and local lighting. Reading content never moves with the lens. */
export const LiquidSurface = forwardRef<HTMLDivElement, HTMLAttributes<HTMLDivElement> & { active?: boolean }>(function LiquidSurface({ active = true, className = "", children, ...props }, forwardedRef) {
  const surface = useRef<HTMLDivElement | null>(null);
  const frame = useRef<number | null>(null);
  useEffect(() => () => { if (frame.current !== null) cancelAnimationFrame(frame.current); }, []);
  return <div {...props} className={`${className}${active ? " workspace-glass liquid-surface" : ""}`}
    ref={node => { surface.current = node; if (typeof forwardedRef === "function") forwardedRef(node); else if (forwardedRef) forwardedRef.current = node; }}
    onPointerMove={event => {
      props.onPointerMove?.(event);
      if (!active || event.pointerType === "touch" || frame.current !== null) return;
      const node = event.currentTarget;
      const bounds = node.getBoundingClientRect();
      const x = event.clientX - bounds.left, y = event.clientY - bounds.top;
      frame.current = requestAnimationFrame(() => {
        frame.current = null;
        if (surface.current === node) { node.style.setProperty("--light-x", `${x}px`); node.style.setProperty("--light-y", `${y}px`); }
      });
    }}>
    {active && <LiquidGlassRim />}{children}
  </div>;
});
