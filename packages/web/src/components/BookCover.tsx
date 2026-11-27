import { useId, useMemo } from "react";
import { fallbackCoverArt, layoutFallbackTitle, type FallbackCoverShape } from "../lib/fallback-cover";

/** 三种形态的画布与叠字排版（viewBox 坐标；slice 裁切让 3:4 底图铺满任意形态）。 */
const CANVAS: Readonly<Record<FallbackCoverShape, { w: number; h: number; titleY: number; subY: number; fs: number; perLine: number }>> = {
  portrait: { w: 300, h: 408, titleY: 372, subY: 392, fs: 30, perLine: 4 },
  square: { w: 300, h: 300, titleY: 272, subY: 290, fs: 26, perLine: 4 },
  banner: { w: 300, h: 150, titleY: 128, subY: 144, fs: 18, perLine: 8 },
};

const TITLE_FONT = "'Songti SC','STSong','Noto Serif SC',serif";
const SUB_FONT = "'PingFang SC','Microsoft YaHei',sans-serif";

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/**
 * 全站统一的封面出口（天工生图的展示端门面）：有真封面显示真封面，
 * 没有就落统一兜底引擎（lib/fallback-cover.ts 的天王级无字底图）。
 *
 * 书名/作者按天王海报式叠印：底部渐变暗场 + 宋体金字书名 + 作者行，
 * 全部画在随容器缩放的内联 SVG 里——同一张底图配任何书名，字永不糊。
 *
 * 页面自己叠书名的场合（脑洞牌/扫榜/分享落地页/小芯片）传 bare，
 * 兜底只出画，避免双书名。
 */
export interface BookCoverProps {
  /** 已按部署环境拼好的真封面地址；空则走兜底。 */
  src?: string | null;
  title: string;
  /** 已选定的无字封面底图，仍沿用统一的书名排版。 */
  fallbackSrc?: string;
  /** 题材/流派：参与兜底选图。 */
  genre?: string | null;
  shape?: FallbackCoverShape;
  bare?: boolean;
  /** 兜底海报的作者行，仅非 bare 生效。 */
  subtitle?: string | null;
  className?: string;
  alt?: string;
}

export function BookCover({ src, fallbackSrc, title, genre, shape = "portrait", bare, subtitle, className, alt }: BookCoverProps) {
  const shadeId = useId();
  const art = useMemo(() => fallbackSrc ?? fallbackCoverArt(title, { genre, shape }), [fallbackSrc, title, genre, shape]);
  if (src) {
    return <img className={className} src={src} alt={alt ?? `${title} 封面`} loading="lazy" draggable={false} />;
  }
  const canvas = CANVAS[shape];
  const lines = bare ? [] : layoutFallbackTitle(title).slice(0, 2);
  const fontSize = lines.length > 1 ? canvas.fs * 0.72 : canvas.fs;
  return (
    <svg
      className={className}
      role="img"
      aria-label={alt ?? `${title} 封面`}
      viewBox={`0 0 ${canvas.w} ${canvas.h}`}
      preserveAspectRatio="xMidYMid slice"
    >
      {art ? <image href={art} width={canvas.w} height={canvas.h} preserveAspectRatio="xMidYMid slice" /> : null}
      {lines.length > 0 && (
        <g>
          <defs>
            <linearGradient id={shadeId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor="rgba(6,8,16,0)" />
              <stop offset="1" stopColor="rgba(6,8,16,0.88)" />
            </linearGradient>
          </defs>
          <rect x="0" y={canvas.h * 0.55} width={canvas.w} height={canvas.h * 0.45} fill={`url(#${shadeId})`} />
          {lines.map((line, index) => (
            <text
              key={line}
              x={canvas.w / 2}
              y={canvas.titleY + index * fontSize * 1.18}
              textAnchor="middle"
              fontFamily={TITLE_FONT}
              fontSize={fontSize}
              fontWeight={700}
              letterSpacing="2"
              fill="var(--cover-fallback-title)"
              stroke="rgba(0,0,0,0.55)"
              strokeWidth="0.6"
              style={{ paintOrder: "stroke" }}
            >{esc(line)}</text>
          ))}
          {subtitle?.trim() && lines.length === 1 ? (
            <text
              x={canvas.w / 2}
              y={canvas.subY}
              textAnchor="middle"
              fontFamily={SUB_FONT}
              fontSize={Math.max(canvas.fs * 0.36, 9)}
              letterSpacing="1"
              fill="rgba(247,231,189,0.8)"
            >{esc(subtitle.trim().slice(0, 20))}</text>
          ) : null}
        </g>
      )}
    </svg>
  );
}
