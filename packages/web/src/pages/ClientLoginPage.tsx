import { useEffect, useRef, useState, type CSSProperties } from "react";
import { apiUrl } from "../lib/api-origin";
import { prefersReducedMotion } from "../hooks/use-reduced-motion";
import { FluidFire } from "../components/FluidFire";
import { useFlameIntro, INTRO_MAIN, INTRO_SUB } from "./SiteHomePage";
import { useBlockWall } from "../components/BlockWallBackground";
import { Button } from "../components/ui/Button";
import "../styles/site-capabilities.css";
import "../styles/site-home.css";

/**
 * ClientLoginPage —— 客户端（DMG）登录页（老板 2026-10-06：官网首页复制过来砍掉多余的）。
 *
 * 保留官网首页的招牌视觉：人脸方块墙（useBlockWall 视频纹理→小方块 3D 凸起→凸起面浮现书名）
 * + 流体火焰双层全页背景；砍掉导航/能力区/定价/文档/footer。中央只有品牌与「授权登录」。
 * 登录/注册在中转站完成，授权回调后自动返回客户端进书房。
 */

const WALL_TITLE_SEEDS = ["斗罗大陆", "斗破苍穹", "武动乾坤", "遮天", "完美世界", "凡人修仙传"] as const;

interface TianwangCatalogLite {
  readonly authors?: ReadonlyArray<{ readonly books?: ReadonlyArray<{ readonly title: string }> }>;
}

/** 方块墙书名轮播：天王模板库真实书目优先，离线/为空时兜底首屏种子。（与官网首页同源） */
function useWallTitles(): readonly string[] {
  const [titles, setTitles] = useState<readonly string[]>(WALL_TITLE_SEEDS);
  useEffect(() => {
    let cancelled = false;
    fetch(apiUrl("/api/v1/tianwang/catalog"))
      .then((res) => (res.ok ? res.json() : null))
      .then((data: TianwangCatalogLite | null) => {
        if (cancelled || !data) return;
        const list = (data.authors ?? []).flatMap((a) => (a.books ?? []).map((b) => b.title));
        if (list.length > 0) setTitles(list);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);
  return titles;
}

export function ClientLoginPage({ onLogin, error }: { onLogin: () => void; error?: string }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const sampleRef = useRef<HTMLCanvasElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const glyphCanvasRef = useRef<HTMLCanvasElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const flameRef = useRef<HTMLCanvasElement>(null);
  const flameVideoRef = useRef<HTMLVideoElement>(null);
  const fxRef = useRef<HTMLCanvasElement>(null);
  const introPhase = useFlameIntro(stageRef, flameRef, flameVideoRef, fxRef);

  const wallTitles = useWallTitles();
  const [wallTitleIndex, setWallTitleIndex] = useState(0);
  useEffect(() => {
    setWallTitleIndex(0);
  }, [wallTitles]);
  useEffect(() => {
    if (prefersReducedMotion() || wallTitles.length <= 1) return;
    const timer = window.setInterval(() => {
      setWallTitleIndex((index) => (index + 1) % wallTitles.length);
    }, 3600);
    return () => window.clearInterval(timer);
  }, [wallTitles.length]);

  const { ready } = useBlockWall(videoRef, sampleRef, canvasRef, {
    glyphs: wallTitles[wallTitleIndex] ?? WALL_TITLE_SEEDS[0],
    glyphCanvasRef,
  });

  return (
    /* 与官网同款钉死深色（2026-10-07）：方块墙+火焰是暗场设计，不读全局主题。 */
    <div className="nova-runtime dark">
      {/* 全页背景双层：人脸方块墙（z0，fixed）+ 流体火焰（z1，screen 混合）——与官网首页同一套 */}
      <video
        ref={videoRef}
        className="nova-hero-video"
        playsInline
        muted
        autoPlay
        loop
        crossOrigin="anonymous"
        aria-hidden="true"
      />
      <canvas ref={sampleRef} className="nova-hero-sample" aria-hidden="true" />
      <canvas
        ref={canvasRef}
        className={`nova-wall-bg ${ready ? "is-ready" : ""}`}
        aria-hidden="true"
      />
      <FluidFire className="nova-fluid-bg" dormant />
      <canvas ref={glyphCanvasRef} className="nova-wall-glyphs" aria-hidden="true" />
      <section className="nova-hero">
        <div
          ref={stageRef}
          className={`nova-hero-content${introPhase === "play" ? " hero-intro" : ""}${introPhase === "done" ? " is-settled is-smolder" : ""}`}
        >
          <h1 className="nova-hero-brand">焚诀</h1>
          <div className="hero-stage">
            <div className="hero-flame" aria-hidden="true">
              <img className="hero-flame-still" src="/brand/hero/flame-logo-idle.webp" alt="" />
              <canvas ref={flameRef} className="hero-flame-canvas" />
              <video ref={flameVideoRef} className="hero-flame-src" muted playsInline loop preload="auto">
                <source src="/brand/hero/flame-logo-breath.webm" type="video/webm" />
                <source src="/brand/hero/flame-logo-breath.mp4" type="video/mp4" />
              </video>
            </div>
            <p className="nova-hero-title" aria-label={`${INTRO_MAIN}。${INTRO_SUB}`}>
              <span className="hero-mainline" aria-hidden="true">
                {INTRO_MAIN.split("").map((ch, i) => (
                  <span key={i} className="ht-char" data-main={i} style={{ "--i": i } as CSSProperties}>{ch}</span>
                ))}
              </span>
              <span className="nova-hero-title-sub" aria-hidden="true">
                {INTRO_SUB.split("").map((ch, i) => (
                  <span key={i} className="ht-char" data-sub={i}>{ch}</span>
                ))}
              </span>
            </p>
          </div>
          <p className="nova-hero-subtitle">登录后，开始你的小说。</p>
          <div className="nova-hero-actions">
            <Button variant="primary" pill className="nova-hero-btn" onClick={onLogin}>
              授权登录
            </Button>
          </div>
          {error && <p role="alert">{error}</p>}
        </div>
        <canvas ref={fxRef} className="hero-fx" aria-hidden="true" />
      </section>
    </div>
  );
}
