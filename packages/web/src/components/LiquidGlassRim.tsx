import { useEffect, useId, useRef, useState } from "react";

/** Refracts only the clear perimeter; the reading surface stays stable.
 * SVG backdrop displacement is progressive enhancement. The CSS rim also works
 * on WebKit/WebView versions which only support conventional backdrop filters.
 */
export function LiquidGlassRim() {
  const id = `glass-${useId().replace(/:/g, "")}`;
  const ref = useRef<SVGSVGElement>(null);
  const [map, setMap] = useState<string>();
  useEffect(() => {
    const surface = ref.current?.parentElement;
    if (!surface) return;
    surface.style.setProperty("--glass-lens", `url(#${id})`);
    const update = () => {
      const width = surface.clientWidth, height = surface.clientHeight;
      if (!width || !height) return;
      const ratio = Math.min(1, 320 / Math.max(width, height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(width * ratio)); canvas.height = Math.max(1, Math.round(height * ratio));
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      const image = ctx.createImageData(canvas.width, canvas.height);
      const radius = Math.min(parseFloat(getComputedStyle(surface).borderTopLeftRadius) || 24, width / 2, height / 2);
      for (let y = 0; y < canvas.height; y++) for (let x = 0; x < canvas.width; x++) {
        const px = (x + .5) / ratio - width / 2, py = (y + .5) / ratio - height / 2;
        const qx = Math.abs(px) - (width / 2 - radius), qy = Math.abs(py) - (height / 2 - radius);
        const ox = Math.max(qx, 0), oy = Math.max(qy, 0), length = Math.hypot(ox, oy);
        const distance = length + Math.min(Math.max(qx, qy), 0) - radius;
        const lens = Math.max(0, 1 - Math.abs(distance + 6) / 12);
        const nx = length ? ox / length : qx > qy ? 1 : 0;
        const ny = length ? oy / length : qx > qy ? 0 : 1;
        const offset = (y * canvas.width + x) * 4;
        image.data[offset] = 128 + Math.sign(px) * nx * lens * 90;
        image.data[offset + 1] = 128 + Math.sign(py) * ny * lens * 90;
        image.data[offset + 2] = 128; image.data[offset + 3] = 255;
      }
      ctx.putImageData(image, 0, 0); setMap(canvas.toDataURL());
    };
    update();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update); observer?.observe(surface);
    return () => { observer?.disconnect(); surface.style.removeProperty("--glass-lens"); };
  }, [id]);
  return <svg ref={ref} className="workspace-optics" aria-hidden="true" focusable="false">
    <defs><filter id={id} x="0" y="0" width="100%" height="100%" colorInterpolationFilters="sRGB">
      <feImage href={map} x="0" y="0" width="100%" height="100%" preserveAspectRatio="none" result="rim" />
      <feDisplacementMap in="SourceGraphic" in2="rim" scale="14" xChannelSelector="R" yChannelSelector="G" />
    </filter></defs>
  </svg>;
}
