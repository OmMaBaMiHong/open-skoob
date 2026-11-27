import { useEffect, useMemo, useRef, useState } from "react";
import { useTheme } from "../hooks/use-theme";
import { cssToken } from "../lib/css-token";
import { FluidFire } from "./FluidFire";

// 招牌视觉「人脸霓虹视频方块墙」（源自 nuwa.world e7 组件的 1:1 复刻）：
// 视频纹理 → 60×40 离屏采样 → 逐帧运动检测 → 运动处方块 3D 凸起 → 凸起面浮现书名文字
const NUWA_VIDEO_SRC = "/c6-circuits-face-neon.mp4";

interface Cell {
  r: number;
  g: number;
  b: number;
  motion: number;
  targetElevation: number;
  currentElevation: number;
}

function hexToRgb(hex: string): { r: number; g: number; b: number } {
  const h = hex.replace("#", "");
  return {
    r: parseInt(h.slice(0, 2), 16),
    g: parseInt(h.slice(2, 4), 16),
    b: parseInt(h.slice(4, 6), 16),
  };
}

/**
 * · 方块墙文字层：方块「大凸起」时，在顶面上浮现小说名字的一个字。
 *   字体走 CJK 无衬线栈（canvas 里没有 CSS 变量可用，与 global.css 的 --ns-font 保持同一条回退链）。
 */
const GLYPH_FONT =
  '"PingFang SC", "HarmonyOS Sans SC", "Source Han Sans SC", "Noto Sans SC", "Hiragino Sans GB", "Microsoft YaHei", system-ui, sans-serif';
/**
 * 显字阈值，以 maxElevation 为基准的比例。
 * 注意别按「名义满格」来定：实测这段人脸视频的运动量，逐帧平滑后的 elevation
 * 峰值只到 ~25（maxElevation 的一半），所以比例取 0.55 会一个字都画不出来。
 * 0.25（≈12.5）对应典型帧百余个凸起格：字够密能读出书名，又不会盖过 Hero 标题。
 */
const GLYPH_REVEAL_RATIO = 0.25;
/**
 * 再抬升 maxElevation 的这个比例，透明度就淡入到满。
 * 跨度要窄（0.06 ≈ 再抬 3）：多数格子的 elevation 只在阈值上方几点徘徊，
 * 跨度一宽，字就永远停在 0.2 透明度上，看着像脏点而不是字。
 */
const GLYPH_FADE_RATIO = 0.06;
/** 每帧最多画多少个字，兜住最坏情况下的绘制开销（超出会按扫描顺序截断） */
const GLYPH_BUDGET = 400;
/** 顶面字号相对方块边长的比例 */
const GLYPH_SIZE_RATIO = 0.72;

/**
 * 确定性散列：同一格永远落在同一个字上。
 * 若按帧随机，方块每次凸起都会跳字，观感是噪点而不是「墙上写着书名」。
 */
export function glyphForCell(x: number, y: number, glyphCount: number): number {
  if (glyphCount <= 0) return 0;
  return (x * 7 + y * 13) % glyphCount;
}

export interface BlockWallOptions {
  /** 要浮现在凸起方块上的文字（通常是小说名）。不传则完全不画文字。 */
  readonly glyphs?: string;
  /** 配色：dark=墨黑方块与冰蓝字牌；light=白色浅浮雕，保留视频明暗与方块运动。 */
  readonly variant?: "dark" | "light";
  /** 深色字牌画在火焰上方，仍复用当前网格和帧；浅色保持原来的绘制路径。 */
  readonly glyphCanvasRef?: React.RefObject<HTMLCanvasElement | null>;
  /** 同一特效的展示强度：官网保留亮部，工作台降低装饰对正文的干扰。 */
  readonly presentation?: "showcase" | "workspace";
}

/** 浅色浮雕：白色块面、少量暖染、轻侧影；颜色在初始化时读取现有 token。 */
const LIGHT_PALETTE = {
  face: (luma: number, base: ReturnType<typeof hexToRgb>, tint: ReturnType<typeof hexToRgb>) => {
    const t = Math.min(1, luma * 2.2) ** 1.3 * 0.35;
    return {
      r: Math.round(base.r * (1 - t) + tint.r * t),
      g: Math.round(base.g * (1 - t) + tint.g * t),
      b: Math.round(base.b * (1 - t) + tint.b * t),
    };
  },
  sideShade: [0.97, 0.94] as const,
};

/** 视频明暗驱动墨黑块面，局部色彩由原有流体火焰提供，暗部不再整体抬成暖灰。 */
const DARK_PALETTE = {
  face: (cell: Cell, base: ReturnType<typeof hexToRgb>, highlight: ReturnType<typeof hexToRgb>, workspace: boolean) => {
    const luma = (cell.r * 0.299 + cell.g * 0.587 + cell.b * 0.114) / 102;
    const lift = Math.min(1, luma) ** 1.25 * (0.7 + cell.currentElevation * 0.006) * (workspace ? 0.92 : 1);
    return {
      r: Math.round(base.r + (highlight.r - base.r) * lift),
      g: Math.round(base.g + (highlight.g - base.g) * lift),
      b: Math.round(base.b + (highlight.b - base.b) * lift),
    };
  },
  sideShade: [0.68, 0.4] as const,
};

export function useBlockWall(
  videoRef: React.RefObject<HTMLVideoElement | null>,
  sampleRef: React.RefObject<HTMLCanvasElement | null>,
  canvasRef: React.RefObject<HTMLCanvasElement | null>,
  options?: BlockWallOptions,
): { readonly ready: boolean } {
  const gridCols = 60;
  const gridRows = 40;
  const maxElevation = 50;
  const motionSensitivity = 0.25;
  const elevationSmoothing = 0.2;
  // 画布吃不到 CSS 变量继承，固定色在运行时经 cssToken 读令牌真值（tokens.css --home-wall-*）。
  // 主题切换不改 rAF 依赖：色板走 ref，渲染循环每帧读最新值。
  const variant = options?.variant ?? "dark";
  const variantRef = useRef(variant);
  variantRef.current = variant;
  const presentationRef = useRef(options?.presentation ?? "showcase");
  presentationRef.current = options?.presentation ?? "showcase";
  const glyphCanvasRef = options?.glyphCanvasRef;
  const lightPalette = useMemo(() => ({
    bg: cssToken("--home-wall-bg-light"),
    edge: hexToRgb(cssToken("--home-wall-edge-light")),
    face: hexToRgb(cssToken("--home-wall-face-light")),
    tint: hexToRgb(cssToken("--home-wall-tint-light")),
    glyph: hexToRgb(cssToken("--home-wall-glyph-light")),
    glow: hexToRgb(cssToken("--home-wall-glyph-glow-light")),
  }), []);
  const darkPalette = useMemo(() => ({
    bg: cssToken("--home-wall-bg"),
    face: hexToRgb(cssToken("--home-wall-face-dark")),
    highlight: hexToRgb(cssToken("--home-wall-highlight-dark")),
    edge: hexToRgb(cssToken("--home-wall-edge")),
    glyph: hexToRgb(cssToken("--home-wall-glyph-dark")),
    glow: hexToRgb(cssToken("--home-wall-glyph-glow-dark")),
    stroke: hexToRgb(cssToken("--home-wall-glyph-stroke-dark")),
  }), []);
  const mirror = true;
  const gapRatio = 0.05;
  const darken = 0.6;
  const borderOpacity = 0.04;
  const borderOpacityLight = 0.10;

  const rafRef = useRef<number | null>(null);
  const gridRef = useRef<Cell[][]>([]);
  const prevFrameRef = useRef<Uint8ClampedArray | null>(null);
  const [ready, setReady] = useState(false);

  // 按码点拆分（emoji 安全）；走 ref 传给渲染循环，避免换文字时重启 rAF
  const glyphs = useMemo(() => Array.from(options?.glyphs ?? ""), [options?.glyphs]);
  const glyphsRef = useRef<readonly string[]>(glyphs);
  useEffect(() => {
    glyphsRef.current = glyphs;
  }, [glyphs]);

  // 初始化网格
  useEffect(() => {
    const grid: Cell[][] = [];
    for (let y = 0; y < gridRows; y++) {
      const row: Cell[] = [];
      for (let x = 0; x < gridCols; x++) {
        row.push({ r: 30, g: 30, b: 30, motion: 0, targetElevation: 0, currentElevation: 0 });
      }
      grid.push(row);
    }
    gridRef.current = grid;
  }, []);

  // 加载视频
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const onCanPlay = () => setReady(true);
    video.addEventListener("canplay", onCanPlay);
    video.src = NUWA_VIDEO_SRC;
    video.load();
    return () => {
      video.removeEventListener("canplay", onCanPlay);
    };
  }, [videoRef]);

  // 渲染循环
  useEffect(() => {
    const video = videoRef.current;
    const sample = sampleRef.current;
    const canvas = canvasRef.current;
    if (!video || !sample || !canvas) return;
    const glyphCanvas = glyphCanvasRef?.current;
    const glyphContext = glyphCanvas?.getContext("2d");

    const render = () => {
      rafRef.current = requestAnimationFrame(render);
      // 页面不可见时跳过采样与绘制（rAF 本身也会被浏览器节流，双保险）
      if (document.hidden) return;
      if (video.readyState < 2) return;

      const sctx = sample.getContext("2d", { willReadFrequently: true });
      const dctx = canvas.getContext("2d");
      if (!sctx || !dctx) return;

      sample.width = gridCols;
      sample.height = gridRows;
      sctx.save();
      if (mirror) {
        sctx.scale(-1, 1);
        sctx.drawImage(video, -gridCols, 0, gridCols, gridRows);
      } else {
        sctx.drawImage(video, 0, 0, gridCols, gridRows);
      }
      sctx.restore();

      const data = sctx.getImageData(0, 0, gridCols, gridRows).data;
      const prev = prevFrameRef.current;
      const grid = gridRef.current;
      const fade = 1 - darken;

      for (let y = 0; y < gridRows; y++) {
        for (let x = 0; x < gridCols; x++) {
          const o = (y * gridCols + x) * 4;
          const cell = grid[y]?.[x];
          if (!cell) continue;
          let r = data[o];
          let g = data[o + 1];
          let b = data[o + 2];
          let motion = 0;
          if (prev) {
            const diff = Math.abs(r - prev[o]) + Math.abs(g - prev[o + 1]) + Math.abs(b - prev[o + 2]);
            motion = Math.min(1, diff / 255 / motionSensitivity);
          }
          cell.motion = cell.motion * 0.7 + motion * 0.3;
          if (darken > 0) {
            r = Math.round(r * fade);
            g = Math.round(g * fade);
            b = Math.round(b * fade);
          }
          cell.r = r; cell.g = g; cell.b = b;
          cell.targetElevation = cell.motion * maxElevation;
          cell.currentElevation += (cell.targetElevation - cell.currentElevation) * elevationSmoothing;
        }
      }
      prevFrameRef.current = new Uint8ClampedArray(data);

      const dpr = window.devicePixelRatio || 1;
      const W = canvas.clientWidth;
      const H = canvas.clientHeight;
      canvas.width = W * dpr;
      canvas.height = H * dpr;
      dctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const light = variantRef.current === "light";
      const workspace = presentationRef.current === "workspace";
      if (glyphCanvas && glyphContext) {
        if (light) {
          // 清掉暗色残影并释放绘图缓冲；浅色字牌继续画在原墙面里。
          if (glyphCanvas.width !== 0) { glyphCanvas.width = 0; glyphCanvas.height = 0; }
        } else {
          if (glyphCanvas.width !== canvas.width || glyphCanvas.height !== canvas.height) {
            glyphCanvas.width = canvas.width; glyphCanvas.height = canvas.height;
          }
          glyphContext.setTransform(dpr, 0, 0, dpr, 0, 0);
          glyphContext.clearRect(0, 0, W, H);
        }
      }
      const edge = light ? lightPalette.edge : darkPalette.edge;
      dctx.fillStyle = light ? lightPalette.bg : darkPalette.bg;
      dctx.fillRect(0, 0, W, H);

      const Y = Math.max(W / gridCols, H / gridRows);
      const J = Y * gapRatio;
      const gridW = Y * gridCols;
      const gridH = Y * gridRows;
      const offX = (W - gridW) / 2;
      const offY = (H - gridH) / 2;

      for (let y = 0; y < gridRows; y++) {
        for (let x = 0; x < gridCols; x++) {
          const cell = grid[y]?.[x];
          if (!cell) continue;
          const bx = offX + x * Y;
          const by = offY + y * Y;
          const e = cell.currentElevation;
          const dx = -e * 1.2;
          const dy = -e * 1.8;
          // 两套材质共用视频、网格与位移，不改变方块的运动强度或字牌显现条件。
          const face = light
            ? LIGHT_PALETTE.face((cell.r * 0.299 + cell.g * 0.587 + cell.b * 0.114) / 255, lightPalette.face, lightPalette.tint)
            : DARK_PALETTE.face(cell, darkPalette.face, darkPalette.highlight, workspace);
          const side = (k: number) => `rgb(${Math.round(face.r * k)},${Math.round(face.g * k)},${Math.round(face.b * k)})`;
          if (e > 0.5) {
            dctx.fillStyle = light ? `rgba(90,83,74,${Math.min(0.07, e * 0.005)})` : `rgba(0,0,0,${Math.min(0.32, e * 0.016)})`;
            dctx.fillRect(bx + J / 2 + e * 1.5, by + J / 2 + e * 2, Y - J, Y - J);
            dctx.fillStyle = side(light ? LIGHT_PALETTE.sideShade[0] : DARK_PALETTE.sideShade[0]);
            dctx.beginPath();
            dctx.moveTo(bx + Y - J / 2 + dx, by + J / 2 + dy);
            dctx.lineTo(bx + Y - J / 2, by + J / 2);
            dctx.lineTo(bx + Y - J / 2, by + Y - J / 2);
            dctx.lineTo(bx + Y - J / 2 + dx, by + Y - J / 2 + dy);
            dctx.closePath();
            dctx.fill();
            dctx.fillStyle = side(light ? LIGHT_PALETTE.sideShade[1] : DARK_PALETTE.sideShade[1]);
            dctx.beginPath();
            dctx.moveTo(bx + J / 2 + dx, by + Y - J / 2 + dy);
            dctx.lineTo(bx + J / 2, by + Y - J / 2);
            dctx.lineTo(bx + J / 2, by + Y - J / 2);
            dctx.lineTo(bx + J / 2 + dx, by + Y - J / 2 + dy);
            dctx.closePath();
            dctx.fill();
          }
          dctx.fillStyle = `rgb(${face.r},${face.g},${face.b})`;
          dctx.fillRect(bx + J / 2 + dx, by + J / 2 + dy, Y - J, Y - J);
          dctx.strokeStyle = `rgba(${edge.r},${edge.g},${edge.b},${light ? borderOpacityLight + e * 0.002 : borderOpacity + e * 0.003})`;
          dctx.lineWidth = 0.5;
          dctx.strokeRect(bx + J / 2 + dx, by + J / 2 + dy, Y - J, Y - J);
        }
      }

      // · 文字层：单独一遍，保证字压在所有方块之上，且 font/对齐每帧只设一次
      const glyphChars = glyphsRef.current;
      const charsToRender = glyphChars;

      if (charsToRender.length > 0) {
        const text = !light && glyphContext ? glyphContext : dctx;
        const revealAt = maxElevation * GLYPH_REVEAL_RATIO;
        const fadeSpan = maxElevation * GLYPH_FADE_RATIO;
        text.font = `700 ${(Y - J) * GLYPH_SIZE_RATIO}px ${GLYPH_FONT}`;
        text.textAlign = "center";
        text.textBaseline = "middle";
        let drawn = 0;
        for (let y = 0; y < gridRows && drawn < GLYPH_BUDGET; y++) {
          for (let x = 0; x < gridCols && drawn < GLYPH_BUDGET; x++) {
            const cell = grid[y]?.[x];
            if (!cell) continue;
            const e = cell.currentElevation;
            if (e <= revealAt) continue;
            const alpha = Math.min(0.92, ((e - revealAt) / fadeSpan) * 0.92);
            const charIndex = glyphForCell(x, y, glyphChars.length);
            const char = charsToRender[charIndex];
            if (!char) continue;
            // 顶面中心 = 方块中心 + 挤出位移（与上面的 dx/dy 同一套）
            const cx = offX + x * Y + Y / 2 - e * 1.2;
            const cy = offY + y * Y + Y / 2 - e * 1.8;
            // 深色字牌置于火焰之上，细暗边保护冰蓝字色；
            // 浅色浮雕用淡暖偏移副本 + 灰褐文字，同一套双 pass 结构。
            if (light) {
              const { glyph, glow } = lightPalette;
              dctx.fillStyle = `rgba(${glow.r},${glow.g},${glow.b},${alpha * 0.2})`;
              dctx.fillText(char, cx + 1.5, cy + 1.5);
              dctx.fillStyle = `rgba(${glyph.r},${glyph.g},${glyph.b},${alpha * 0.7})`;
              dctx.fillText(char, cx, cy);
            } else {
              const { glyph, glow, stroke } = darkPalette;
              text.lineWidth = 1.5;
              text.lineJoin = "round";
              text.strokeStyle = `rgba(${stroke.r},${stroke.g},${stroke.b},${alpha * 0.95})`;
              text.strokeText(char, cx, cy);
              text.fillStyle = `rgba(${glow.r},${glow.g},${glow.b},${alpha * 0.4})`;
              text.fillText(char, cx + 1, cy + 1);
              text.fillStyle = `rgba(${glyph.r},${glyph.g},${glyph.b},${alpha})`;
              text.fillText(char, cx, cy);
            }
            drawn++;
          }
        }
      }
    };

    rafRef.current = requestAnimationFrame(render);
    // 隐藏→可见时视频已跳帧，清掉上一帧采样，避免全墙运动量瞬时飙满
    const onVisibility = () => {
      if (!document.hidden) prevFrameRef.current = null;
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [videoRef, sampleRef, canvasRef, glyphCanvasRef, lightPalette, darkPalette]);

  return { ready };
}

/** 方块墙书名兜底种子：应用内背景与官网首页同款（离线也能转）。 */
export const BLOCK_WALL_TITLE_SEEDS = ["斗罗大陆", "斗破苍穹", "武动乾坤", "遮天", "完美世界", "凡人修仙传"] as const;

/**
 * 应用内背景：官网首屏「人脸霓虹视频方块墙」同款（2026-10-16 老板拍板搬到工作台）。
 * 视频只做运动源不显示——没有可见人脸；方块凸起时浮现书名字符，火色随视频像素走。
 * 双主题：dark=墨黑字墙、橙红火焰与冰蓝字牌；light=白色浅浮雕与透明橙红火焰。
 * 纪律同官网：页面不可见跳过采样；reduced-motion 由 FluidFire 内部处理为静帧。
 */
export function BlockWallBackground({ titles, className }: {
  /** 方块墙上轮流浮现的书名；缺省用兜底种子。 */
  readonly titles?: readonly string[];
  readonly className?: string;
}) {
  const { theme } = useTheme();
  const videoRef = useRef<HTMLVideoElement>(null);
  const sampleRef = useRef<HTMLCanvasElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const glyphCanvasRef = useRef<HTMLCanvasElement>(null);
  const seeds = titles ?? BLOCK_WALL_TITLE_SEEDS;
  const [index, setIndex] = useState(0);
  useEffect(() => {
    if (seeds.length <= 1) return;
    const timer = window.setInterval(() => setIndex(i => (i + 1) % seeds.length), 3600);
    return () => window.clearInterval(timer);
  }, [seeds.length]);
  const { ready } = useBlockWall(videoRef, sampleRef, canvasRef, {
    glyphs: seeds[index] ?? seeds[0], variant: theme, presentation: "workspace", glyphCanvasRef,
  });
  return (
    <div className={["blockwall-bg", className].filter(Boolean).join(" ")} aria-hidden="true">
      <video ref={videoRef} className="nova-hero-video" playsInline muted autoPlay loop crossOrigin="anonymous" />
      <canvas ref={sampleRef} className="nova-hero-sample" />
      <canvas ref={canvasRef} className={`nova-wall-bg ${ready ? "is-ready" : ""}`} />
      <FluidFire className="nova-fluid-bg" variant={theme} />
      <canvas ref={glyphCanvasRef} className="nova-wall-glyphs" />
    </div>
  );
}
