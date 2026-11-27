/**
 * 官网首页（/site）—— 从老前端 packages/studio/src/pages/NovaHomePage.tsx 移植。
 *
 * 适配点：
 * - react-router v6（history 路由）替代老的 hash 路由：页内锚点仍用 id + scrollIntoView，
 *   跨页跳转全部改 navigate / Link（/create、/pricing、/site/docs/...）；
 * - 语言和主题共用全局 hook；2026-10-17 用户要求官网与工作台默认跟随系统，
 *   墙面、火焰和内容一起消费同一生效主题；
 * - 天王模板库书名录（方块墙文字种子）改走 v2 的绝对地址 API（api-origin），
 *   后端不在线时静默回退到内置种子，页面不受影响。
 *
 * 视觉体系：人脸方块墙（useBlockWall）+ 流体火焰（FluidFire）双层全页 fixed 背景，
 * 半透明 section 罩在上面滚动。样式在 styles/global.css 末尾的 nova-* 段。
 */
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Link, useNavigate } from "react-router-dom";
import {
  Menu, X, ChevronDown, ArrowLeft, ArrowRight, ArrowUpRight, ChevronRight,
  BookOpen, Compass, FileCode2, Orbit, TrendingUp, Wrench,
  Check, Github,
} from "lucide-react";
import { useI18n } from "../i18n";
import { apiUrl } from "../lib/api-origin";
import { prefersReducedMotion } from "../hooks/use-reduced-motion";
import { SkoobLogo } from "../components/SkoobLogo";
import { IcpNotice } from "../components/IcpNotice";
import { FluidFire, emitFluidSplat, steerFluidEmitter } from "../components/FluidFire";
import { useBlockWall } from "../components/BlockWallBackground";
import { useTheme } from "../hooks/use-theme";
import { ThemeSelect } from "../components/ThemeSelect";
import { usePlansCatalog } from "../hooks/use-plans-catalog";
import { useDragScroll } from "../hooks/use-drag-scroll";
import { Button } from "../components/ui/Button";
import "../styles/site-capabilities.css";
import "../styles/site-home.css";
import { SiteWorkbenchShowcase } from "../components/SiteWorkbenchShowcase";


/* ------------------------------------------------------------------ */
/* 营销内容数据（焚诀 Skoob · AI 网文创作工作室）                        */
/* ------------------------------------------------------------------ */

/** 方块墙书名兜底种子：离线 / 天王模板库为空时用。 */
const WALL_TITLE_SEEDS = ["斗罗大陆", "斗破苍穹", "武动乾坤", "遮天", "完美世界", "凡人修仙传"] as const;

/** 天王模板库目录的最小类型（本页只用 authors[].books[].title 做方块墙文字种子）。 */
interface TianwangCatalogLite {
  readonly authors?: ReadonlyArray<{
    readonly books: ReadonlyArray<{ readonly title: string }>;
  }>;
}

/** 拉天王模板库书目：后端不在线/为空时静默回退内置种子，绝不影响首屏。 */
function useWallTitles(): readonly string[] {
  const [titles, setTitles] = useState<readonly string[]>(WALL_TITLE_SEEDS);
  useEffect(() => {
    let cancelled = false;
    fetch(apiUrl("/api/v1/tianwang/catalog"))
      .then((res) => (res.ok ? res.json() : null))
      .then((data: TianwangCatalogLite | null) => {
        if (cancelled || !data) return;
        const list = (data.authors ?? []).flatMap((a) => a.books.map((b) => b.title));
        if (list.length > 0) setTitles(list);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);
  return titles;
}

const ENGINES = [
  {
    name: "天魔引擎", en: "TIANMO", role: "发现灵感", Icon: TrendingUp,
    desc: "灵感与选题：聚合热点、分析素材、生成脑洞，把值得展开的方向整理成故事种子，交给作者选择。",
    features: ["热点与素材采集", "脑洞与选题", "书名简介参考", "衔接创作意图卡"],
  },
  {
    name: "天王引擎", en: "TIANWANG", role: "积累知识", Icon: BookOpen,
    desc: "拆书与知识资产：从原文提炼结构、设定和关系，将分析结果沉淀为可检索的知识，管理创作与拆书的模板、风格和策略路由。",
    features: ["八师逆向拆书", "小说知识检索", "多模板与风格组合", "按步骤与题材路由"],
  },
  {
    name: "天衍引擎", en: "TIANYAN", role: "推演世界", Icon: Orbit,
    desc: "世界仿真：以本体、实体关系和智能体状态模拟互动与事件，为大纲、卷与循环、章节创作提供推演素材。",
    features: ["世界本体与图谱", "智能体互动", "事件与状态演化", "分阶段仿真记录"],
  },
  {
    name: "天工引擎", en: "TIANGONG", role: "创作工具", Icon: Wrench,
    desc: "工具类引擎：为小说创作提供 AI 生图、封面制作、AI 检测与文本改写，把画面与文字的打磨连接到创作过程。",
    features: ["AI 生图与小说封面", "文体与指纹检测", "困惑度评分与问题定位", "文本改写与创作工具"],
  },
] as const;

/** 首屏开场文案：主线逐字点亮（老板 2026-10-07 选定 A+B 混合方向），副线衬线大字距。 */
export const INTRO_MAIN = "征战诸天小说界";
export const INTRO_SUB = "证道起点 · 百万稿费 · 千万版权IP";

type IntroPhase = "idle" | "play" | "done";

interface FlamePuff { x: number; y: number; vx: number; vy: number; life: number; decay: number; hue: number; r: number; }

/**
 * 喷火视频（public/brand/hero/flame-logo-breath.*，黑底 1280×720 源，压到 960×540）里的关键时刻（秒），
 * 由逐帧亮度测得：0.25~1.5 嘴里蓄力，1.55 光束喷出、0.15 秒到画面右缘，4.3 开始收火，4.45 收完。
 * 首帧与末帧几乎一致（差 1/255），循环无缝。
 */
const BREATH_CUE = { suck: 0.5, beam: 1.55, flood: 3.4, release: 4.35 } as const;
/** 视频画面里嘴（光束起点）与光束淡出点的位置（相对画布宽高）；淡出点与 CSS mask 对齐。 */
const FLAME_MOUTH = { x: 0.38, y: 0.49 } as const;
const FLAME_TIP = { x: 0.9, y: 0.49 } as const;
/** 黑→透明：亮度增益与噪声门限（与 flame-logo-idle.webp 的离线公式一致）。 */
const KEY_GAIN = 1.25;
const KEY_FLOOR = 14;

/**
 * 首屏喷火（老板 2026-10-07 定稿：logo 小火人视频 + 背景同一团火）：
 * 视频逐帧黑底转透明画到画布上，排在文案后面；页面按视频播放时刻驱动——
 * 蓄力时把背景那团游走的火吸回嘴边（开场时它本就熄着），光束一出文案逐字燃起、
 * 背景火团骑在光束尖端越烧越旺，收火前扇形漫火铺满屏，收完撒手让火团回到背景游走。
 * 视频首尾无缝相接、连续循环（不停顿）：每轮蓄力时把游走的火团吸回嘴边再喷出，文字被重新烧一遍——
 * 火团的链条是"尖端撒手 → 背景游走 → 吸回嘴边 → 再喷出"，前景背景始终是同一团火。
 *
 * 纪律：reduced-motion / 无 JS 只显示透明静止图与终态文案；后台标签页等可见再开演；
 * 滚轮/点击/按键跳过开场；视频起播失败（省电模式拦自动播放）直接落定；
 * 首屏离开视口或标签页隐藏时视频暂停（逐帧抠像不白跑）、不发余烬，回来接着播。
 */
export function useFlameIntro(
  stageRef: React.RefObject<HTMLDivElement | null>,
  flameRef: React.RefObject<HTMLCanvasElement | null>,
  videoRef: React.RefObject<HTMLVideoElement | null>,
  fxRef: React.RefObject<HTMLCanvasElement | null>,
): IntroPhase {
  const [phase, setPhase] = useState<IntroPhase>(() => (prefersReducedMotion() ? "done" : "idle"));
  // 挂载只跑一次：不能用 phase 当依赖——setPhase("play") 会触发重跑，
  // 清理函数把刚排好的时间线全清掉（StrictMode 下必现）。
  const startedRef = useRef(false);

  useEffect(() => {
    if (startedRef.current || prefersReducedMotion()) return;
    startedRef.current = true;
    const stage = stageRef.current;
    const flame = flameRef.current;
    const video = videoRef.current;
    const fx = fxRef.current;
    const ctx = fx?.getContext("2d") ?? null;
    const fctx = flame?.getContext("2d", { willReadFrequently: true }) ?? null;
    if (!stage || !flame || !video || !fx || !ctx || !fctx) { setPhase("done"); return; }

    const fluidBg = document.querySelector(".nova-fluid-bg");
    const mainChars = [...stage.querySelectorAll<HTMLElement>(".ht-char[data-main]")];
    const subChars = [...stage.querySelectorAll<HTMLElement>(".ht-char[data-sub]")];

    const timers: number[] = [];
    const intervals: number[] = [];
    const at = (ms: number, fn: () => void) => timers.push(window.setTimeout(fn, ms));
    let raf = 0;
    let frameRaf = 0;
    let sweepRaf = 0;
    let floodRaf = 0;
    let puffs: FlamePuff[] = [];
    let onScreen = true;
    let introDone = false;
    let disposed = false;
    let firstCycle = true;

    /* ---- 尺寸 ---- */
    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      fx.width = fx.clientWidth * dpr;
      fx.height = fx.clientHeight * dpr;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      // 抠像画布：显示尺寸 × dpr，封顶视频原宽 960，逐像素处理量可控
      const w = Math.min(960, Math.round(flame.clientWidth * dpr));
      flame.width = w;
      flame.height = Math.round((w * 9) / 16);
      drawFrame();
    };

    /* ---- 视频帧抠像：黑→透明（亮度即不透明度，再反预乘回原色），等效 screen 叠加 ---- */
    const drawFrame = () => {
      if (video.readyState < 2 || flame.width === 0) return;
      const w = flame.width;
      const h = flame.height;
      fctx.drawImage(video, 0, 0, w, h);
      const img = fctx.getImageData(0, 0, w, h);
      const d = img.data;
      for (let i = 0; i < d.length; i += 4) {
        const r = d[i]!, g = d[i + 1]!, b = d[i + 2]!;
        const m = r > g ? (r > b ? r : b) : (g > b ? g : b);
        if (m < KEY_FLOOR) { d[i + 3] = 0; continue; }
        const a = Math.min(1, (m * KEY_GAIN) / 255);
        d[i] = Math.min(255, r / a);
        d[i + 1] = Math.min(255, g / a);
        d[i + 2] = Math.min(255, b / a);
        d[i + 3] = a * 255;
      }
      fctx.putImageData(img, 0, 0);
      // 挂在 .hero-flame 上：舞台的 className 由 React 按 phase 重写，挂那儿会被冲掉
      flame.parentElement?.classList.add("is-live");
    };

    /* ---- 坐标 ---- */
    const at01 = (el: Element, x: number, y: number) => {
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width * x, y: r.top + r.height * y };
    };
    const mouth = () => at01(flame, FLAME_MOUTH.x, FLAME_MOUTH.y);
    const tip = () => at01(flame, FLAME_TIP.x, FLAME_TIP.y);
    const hold = (p: { x: number; y: number }) => ({ clientX: p.x, clientY: p.y });

    /* ---- 前景火星粒子 ---- */
    /** 视口坐标入参，换算到粒子画布本地坐标（fx 铺在 nova-hero 上，原点不是视口）。 */
    const spawn = (x: number, y: number, vx: number, vy: number, r: number, decay = 0.028, hue = 18 + Math.random() * 24) => {
      const o = fx.getBoundingClientRect();
      puffs.push({ x: x - o.left, y: y - o.top, vx, vy, life: 1, decay, hue, r });
    };
    const tick = () => {
      ctx.clearRect(0, 0, fx.clientWidth, fx.clientHeight);
      ctx.globalCompositeOperation = "lighter";
      puffs = puffs.filter((p) => p.life > 0.02);
      for (const p of puffs) {
        p.x += p.vx;
        p.y += p.vy;
        p.vy -= 0.035;
        p.vx *= 0.975;
        p.life -= p.decay;
        p.r *= 0.988;
        ctx.fillStyle = `hsla(${p.hue}, 100%, ${46 + p.life * 20}%, ${p.life * 0.7})`;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r * (0.6 + p.life), 0, Math.PI * 2);
        ctx.fill();
      }
      raf = puffs.length > 0 ? requestAnimationFrame(tick) : 0;
    };
    const kick = () => { if (!raf) raf = requestAnimationFrame(tick); };

    /**
     * 火焰前锋：沿字符基线从左往右扫，前锋掠过的字点亮（首轮）或重新白热（循环轮）450ms。
     */
    const sweep = (chars: HTMLElement[], perCharMs: number, small: boolean) => {
      if (chars.length === 0) return;
      const rects = chars.map((el) => ({ el, r: el.getBoundingClientRect(), hit: false }));
      const start = rects[0]!.r.left;
      const end = rects[rects.length - 1]!.r.right;
      const baseY = rects[0]!.r.top + rects[0]!.r.height * 0.62;
      const total = chars.length * perCharMs;
      const t0 = performance.now();
      const step = () => {
        const p = Math.min(1, (performance.now() - t0) / total);
        const x = start + (end - start) * p;
        spawn(x + (Math.random() - 0.5) * 10, baseY + (Math.random() - 0.5) * 10, 0.6 + Math.random(), -0.8 - Math.random() * 1.4, small ? 1.6 : 2.8, 0.03);
        for (const item of rects) {
          if (!item.hit && x >= item.r.left + item.r.width * 0.25) {
            item.hit = true;
            item.el.classList.add("lit", "burning");
            at(450, () => item.el.classList.remove("burning"));
          }
        }
        kick();
        if (p < 1) sweepRaf = requestAnimationFrame(step);
      };
      sweepRaf = requestAnimationFrame(step);
    };

    /**
     * 漫火：以光束尖端为原点往右侧整屏呈扇形注火，扇面越张越开、射程越来越远，
     * 背景流体烧满全屏后靠自身耗散（约 2~3 秒）退回常态。scale<1 是循环轮的小号版。
     */
    const flood = (ms: number, scale: number) => {
      const t0 = performance.now();
      const reach = Math.hypot(window.innerWidth, window.innerHeight);
      const step = () => {
        const p = Math.min(1, (performance.now() - t0) / ms);
        const o = tip();
        const fan = (0.25 + p * 1.1) * scale; // 扇面半角（弧度），最大约 77°
        const n = Math.round((3 + p * 7) * scale);
        for (let i = 0; i < n; i++) {
          const a = -0.12 + (Math.random() * 2 - 1) * fan;
          const d = reach * (0.05 + Math.random() * (0.2 + p * 0.7)) * scale;
          emitFluidSplat({
            clientX: o.x + Math.cos(a) * d,
            clientY: o.y + Math.sin(a) * d,
            dx: Math.cos(a) * 1800,
            dy: Math.sin(a) * 1800 - 400,
            heat: 2.4 + p * 2,
            radius: 2.2 + p * 3,
          });
        }
        for (let i = 0; i < 4 * scale; i++) {
          const a = -0.12 + (Math.random() * 2 - 1) * fan;
          const v = 7 + Math.random() * 9;
          spawn(o.x, o.y, Math.cos(a) * v, Math.sin(a) * v, 2 + Math.random() * 4, 0.016);
        }
        kick();
        if (p < 1) floodRaf = requestAnimationFrame(step);
      };
      floodRaf = requestAnimationFrame(step);
    };

    /* ---- 一轮：跟着视频播放时刻走 ---- */
    const freshCues = () => ({ suck: false, beam: false, flood: false, release: false });
    let fired = freshCues();
    let beamFrame = 0;
    let lastT = 0;
    const onVideoFrame = () => {
      if (disposed) return;
      drawFrame();
      const t = video.currentTime;
      // 循环回绕（video loop）：新一轮的各个时刻重新待命
      if (t + 1 < lastT) fired = freshCues();
      lastT = t;
      const big = firstCycle;
      if (!fired.suck && t >= BREATH_CUE.suck) {
        fired.suck = true;
        // 蓄力：把四处游走的火团吸回嘴边（开场首轮它本就熄着停在嘴边）
        if (!firstCycle) steerFluidEmitter({ hold: hold(mouth()), heat: 0.5 });
      }
      if (!fired.beam && t >= BREATH_CUE.beam) {
        fired.beam = true;
        fluidBg?.classList.add("is-flare");
        // 光束 0.15 秒到画面右缘：文案紧跟着从左往右烧起来
        at(60, () => sweep(mainChars, 110, false));
        at(560, () => sweep(subChars, 40, true));
      }
      if (fired.beam && !fired.release) {
        // 喷火期间：背景火团骑在光束尖端，火力随时间爬升；尖端往外甩火星、沿光束往流体注火
        const k = Math.min(1, (t - BREATH_CUE.beam) / (BREATH_CUE.flood - BREATH_CUE.beam));
        const peak = big ? 2.2 : 1.3;
        const o = tip();
        steerFluidEmitter({ hold: hold(o), heat: 0.6 + k * peak });
        if (beamFrame++ % 2 === 0) {
          const m = mouth();
          const s = 0.4 + Math.random() * 0.6;
          emitFluidSplat({ clientX: m.x + (o.x - m.x) * s, clientY: m.y + (o.y - m.y) * s, dx: 1400, dy: -250, heat: 1.2 + k * 1.4, radius: 1.3 + k });
        }
        for (let i = 0; i < 2 + k * 3; i++) {
          spawn(o.x, o.y + (Math.random() - 0.5) * 30, 4 + Math.random() * 6, (Math.random() - 0.5) * 3 - 0.6, 1.6 + Math.random() * 3 * (0.6 + k), 0.024);
        }
        kick();
      }
      if (!fired.flood && t >= BREATH_CUE.flood) {
        fired.flood = true;
        flood(900, big ? 1 : 0.55);
      }
      if (!fired.release && t >= BREATH_CUE.release) {
        fired.release = true;
        if (floodRaf) cancelAnimationFrame(floodRaf);
        fluidBg?.classList.remove("is-flare");
        // 撒手：火团带着这口火的余势汇回背景里的游走轨迹
        steerFluidEmitter({ hold: null, heat: 1 });
        if (firstCycle) at(250, finishIntro);
      }
      if (!video.paused) frameRaf = requestAnimationFrame(onVideoFrame);
      else frameRaf = 0;
    };

    /** 开场首轮：火团熄着停在嘴边，从头播（之后靠 video loop 无缝循环）。 */
    const playFirst = () => {
      if (disposed) return;
      fired = freshCues();
      steerFluidEmitter({ hold: hold(mouth()), heat: 0 });
      video.currentTime = 0;
      video.play().then(() => {
        if (!frameRaf) frameRaf = requestAnimationFrame(onVideoFrame);
      }).catch(() => {
        // 自动播放被拦（省电模式等）：停在首帧静止图，开场直接落定
        drawFrame();
        if (firstCycle) finishIntro();
      });
    };

    /** 首屏在视口里且标签页可见才播；离开就暂停并把火团交还背景，回来从停下处接着播。 */
    const live = () => !document.hidden && onScreen;
    const syncPlayback = () => {
      if (!introDone || disposed) return;
      if (live()) {
        if (video.paused) video.play().then(() => { if (!frameRaf) frameRaf = requestAnimationFrame(onVideoFrame); }).catch(() => undefined);
      } else if (!video.paused) {
        video.pause();
        steerFluidEmitter({ hold: null, heat: 1 });
        fluidBg?.classList.remove("is-flare");
      }
    };

    /** 待机：字在余烬里慢烧往上飘火星、定时往背景续一点火；视频自己在循环。 */
    const startIdle = () => {
      syncPlayback();
      intervals.push(window.setInterval(() => {
        if (!live()) return;
        const ch = mainChars[Math.floor(Math.random() * mainChars.length)];
        if (!ch) return;
        const r = ch.getBoundingClientRect();
        spawn(r.left + r.width * (0.2 + Math.random() * 0.6), r.top + r.height * 0.35, (Math.random() - 0.5) * 0.6, -0.6 - Math.random() * 0.9, 1 + Math.random() * 1.6, 0.012);
        kick();
      }, 240));
      intervals.push(window.setInterval(() => {
        if (!live()) return;
        const ch = mainChars[Math.floor(Math.random() * mainChars.length)];
        if (ch) { const p = at01(ch, 0.5, 0.3); emitFluidSplat({ clientX: p.x, clientY: p.y, dx: 0, dy: -400, heat: 0.7 }); }
      }, 1300));
    };

    /** 开场落定（播完或用户打断）：字全亮、CTA 出现、火团交还背景、进待机循环。 */
    const finishIntro = () => {
      if (introDone) return;
      introDone = true;
      firstCycle = false;
      if (sweepRaf) cancelAnimationFrame(sweepRaf);
      if (floodRaf) cancelAnimationFrame(floodRaf);
      fluidBg?.classList.remove("is-flare");
      steerFluidEmitter({ hold: null, heat: 1 });
      [...mainChars, ...subChars].forEach((el) => el.classList.add("lit"));
      // is-settled / is-smolder 在 phase=done 后由 JSX 的 className 给出（React 重渲染会冲掉手加的 class）
      removeSkip();
      setPhase("done");
      startIdle();
    };
    /** 用户打断开场：视频回到首帧（与末帧同姿势）停住，直接落定。 */
    const onSkip = () => {
      if (introDone) return;
      // 视频不停：跳过只是让文案立刻落定，火团交还背景，循环照常
      fired = { suck: true, beam: true, flood: true, release: true };
      finishIntro();
    };
    const skipEvents = ["wheel", "touchstart", "keydown", "pointerdown"] as const;
    const removeSkip = () => skipEvents.forEach((ev) => window.removeEventListener(ev, onSkip));

    const begin = () => {
      setPhase("play");
      skipEvents.forEach((ev) => window.addEventListener(ev, onSkip, { passive: true, once: true }));
      at(3000, () => stage.classList.add("is-settled"));
      // 视频还没缓冲到能播：等 canplay，最多等 2.5 秒，超时直接落定（文案不能一直藏着）
      if (video.readyState >= 3) playFirst();
      else {
        const onReady = () => { window.clearTimeout(giveUp); playFirst(); };
        const giveUp = window.setTimeout(() => { video.removeEventListener("canplay", onReady); finishIntro(); }, 2500);
        timers.push(giveUp);
        video.addEventListener("canplay", onReady, { once: true });
      }
    };

    resize();
    video.addEventListener("loadeddata", drawFrame);
    const io = new IntersectionObserver(([entry]) => { onScreen = entry?.isIntersecting ?? true; syncPlayback(); });
    document.addEventListener("visibilitychange", syncPlayback);
    io.observe(stage);
    window.addEventListener("resize", resize);
    // 后台打开的标签页：等用户真的看见再开演
    const onVisible = () => { if (!document.hidden) { document.removeEventListener("visibilitychange", onVisible); begin(); } };
    if (document.hidden) document.addEventListener("visibilitychange", onVisible);
    else begin();

    return () => {
      startedRef.current = false;
      disposed = true;
      introDone = true;
      timers.forEach(clearTimeout);
      intervals.forEach(clearInterval);
      if (raf) cancelAnimationFrame(raf);
      if (frameRaf) cancelAnimationFrame(frameRaf);
      if (sweepRaf) cancelAnimationFrame(sweepRaf);
      if (floodRaf) cancelAnimationFrame(floodRaf);
      video.pause();
      steerFluidEmitter({ hold: null, heat: 1 });
      removeSkip();
      io.disconnect();
      document.removeEventListener("visibilitychange", syncPlayback);
      video.removeEventListener("loadeddata", drawFrame);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("resize", resize);
      fluidBg?.classList.remove("is-flare");
      stage.classList.remove("is-settled");
      flame.parentElement?.classList.remove("is-live");
    };
  }, [stageRef, flameRef, videoRef, fxRef]);

  return phase;
}

const DOC_CARDS = [
  { title: "产品手册", meta: "PRODUCT · ENGINES · PIPELINE", desc: "小说 Agent · 知识库 · 引擎与创作流程", href: "/site/docs/product-manual", Icon: Compass },
  { title: "用户指南", meta: "QUICKSTART · WORKFLOW · FAQ", desc: "从零开始创作 · 引擎使用 · 会员权益", href: "/site/docs/user-guide", Icon: BookOpen },
  { title: "MCP / API 接入", meta: "MCP · MEMBERSHIP · INTEGRATION", desc: "仿真推演 · 写书拆书 · 接入配置", href: "/site/docs/mcp", Icon: FileCode2 },
] as const;

/** 开源仓库：顶部导航与页脚指向的 GitHub 地址。 */
const GITHUB_REPO_URL = "https://github.com/OmMaBaMiHong/open-skoob";
/** Web 工作台与官网共用入口，不再提供旧原生安装包。 */
function DownloadMenu() {
  return <Link className="hero-download" to="/create">打开 Web 工作台</Link>;
}

/* ------------------------------------------------------------------ */
/* 页面组件                                                             */
/* ------------------------------------------------------------------ */

/** 页内锚点平滑滚动（history 路由下 hash 可自由用于页内锚点）。 */
function scrollToId(id: string) {
  document.getElementById(id)?.scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth", block: "start" });
}

export function SkoobBrand({ variant = "primary" }: { variant?: "primary" | "literary" }) {
  return (
    <Link to="/site" className="nova-logo">
      <SkoobLogo className="nova-logo-img" variant={variant} />
      <span className="nova-logo-text">焚诀 Skoob</span>
    </Link>
  );
}

export function NavDropdown({
  label,
  items,
}: {
  readonly label: string;
  readonly items: ReadonlyArray<{ readonly label: string; readonly target: string }>;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div
      className="nova-nav-item relative"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      <button type="button" className="nova-nav-link inline-flex items-center gap-1">
        {label} <ChevronDown size={14} />
      </button>
      {open && (
        <div className="nova-dropdown">
          {items.map((item) => (
            <button
              key={item.target}
              type="button"
              className="nova-dropdown-item"
              onClick={() => {
                setOpen(false);
                scrollToId(item.target);
              }}
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function CheckIcon() {
  return (
    <span className="nova-check-icon">
      <ChevronRight size={12} />
    </span>
  );
}

/** A single-row capability rail: native touch scrolling, pointer drag and keyboard access. */
function CapabilityRail({ id, label, count, children, variant = "engines" }: {
  id: string; label: string; count: number; children: ReactNode; variant?: "engines" | "steps" | "masters";
}) {
  const track = useRef<HTMLDivElement>(null);
  const pointer = useRef<{ id: number; x: number; left: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [position, setPosition] = useState({ overflow: false, start: true, end: true });
  useEffect(() => {
    const el = track.current;
    if (!el) return;
    const update = () => setPosition({ overflow: el.scrollWidth > el.clientWidth + 2, start: el.scrollLeft < 2, end: el.scrollLeft >= el.scrollWidth - el.clientWidth - 2 });
    update();
    el.addEventListener("scroll", update, { passive: true });
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => { el.removeEventListener("scroll", update); observer.disconnect(); };
  }, [count]);
  const move = (direction: number) => {
    const el = track.current;
    if (el) el.scrollBy({ left: direction * el.clientWidth * 0.8, behavior: prefersReducedMotion() ? "auto" : "smooth" });
  };
  return (
    <div className={`nova-rail nova-rail--${variant}`}>
      <div className="nova-rail-toolbar">
        <span>{String(count).padStart(2, "0")} <span aria-hidden="true">/</span> {label}</span>
        <div className="nova-rail-actions">
          {position.overflow && <span className="nova-rail-hint">拖动探索</span>}
          <button type="button" aria-label={`向前查看${label}`} aria-controls={id} disabled={position.start} onClick={() => move(-1)}><ArrowLeft size={17} /></button>
          <button type="button" aria-label={`向后查看${label}`} aria-controls={id} disabled={position.end} onClick={() => move(1)}><ArrowRight size={17} /></button>
        </div>
      </div>
      <div id={id} ref={track} className="nova-rail-track" role="region" aria-label={`${label}，可横向滚动`} tabIndex={0}
        data-overflow={position.overflow} data-dragging={dragging}
        onKeyDown={event => {
          if (event.target !== event.currentTarget) return;
          if (event.key === "ArrowRight" || event.key === "ArrowLeft") { event.preventDefault(); move(event.key === "ArrowRight" ? 1 : -1); }
          if (event.key === "Home" || event.key === "End") { event.preventDefault(); event.currentTarget.scrollTo({ left: event.key === "Home" ? 0 : event.currentTarget.scrollWidth, behavior: "auto" }); }
        }}
        onPointerDown={event => {
          if (event.pointerType !== "mouse" || event.button !== 0 || !position.overflow) return;
          pointer.current = { id: event.pointerId, x: event.clientX, left: event.currentTarget.scrollLeft };
          event.currentTarget.setPointerCapture(event.pointerId);
          setDragging(true);
        }}
        onPointerMove={event => {
          if (pointer.current?.id === event.pointerId) event.currentTarget.scrollLeft = pointer.current.left - (event.clientX - pointer.current.x);
        }}
        onPointerUp={event => {
          if (pointer.current?.id !== event.pointerId) return;
          pointer.current = null; setDragging(false);
          if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
        }}
        onPointerCancel={() => { pointer.current = null; setDragging(false); }}
        onLostPointerCapture={() => { pointer.current = null; setDragging(false); }}
      >{children}</div>
    </div>
  );
}

function EnginesSection() {
  return (
    <section className="nova-section nova-capabilities" id="engines">
      <div className="nova-section-inner">
        <div className="nova-editorial-head">
          <h2 className="nova-section-title">引擎</h2>
          <p className="nova-section-lead">创作所需，各有所长。</p>
        </div>
        <CapabilityRail id="engine-capability-track" label="引擎能力" count={ENGINES.length}>
          {ENGINES.map((engine, index) => (
            <article key={engine.en} className="nova-capability-card" style={{ "--engine-color": ["var(--accent)", "var(--nova-engine-gold)", "var(--nova-tan-deep)", "var(--nova-engine-flame)"][index] } as CSSProperties}>
              <div className="nova-capability-top"><span>{String(index + 1).padStart(2, "0")}</span><engine.Icon size={29} strokeWidth={1.25} /></div>
              <span className="nova-capability-role">{engine.role}</span>
              <h3>{engine.name}</h3>
              <span className="nova-capability-en">{engine.en}</span>
              <p>{engine.desc}</p>
              <ul>{engine.features.map(feature => <li key={feature}><Check size={13} />{feature}</li>)}</ul>
            </article>
          ))}
        </CapabilityRail>
      </div>
    </section>
  );
}

function PricingSection() {
  const catalog = usePlansCatalog();
  const planRailRef = useDragScroll<HTMLDivElement>();
  return (
    <section className="nova-section" id="pricing">
      <div className="nova-section-inner">
        <div className="nova-section-header centered">
          <h2 className="nova-section-title">定价</h2>
          <p className="nova-section-lead">从脑洞到成书，一条流水线。</p>
        </div>
        <p className="nova-engine-desc">套餐展示供选购参考，成交价格与模型用量以结算页为准；可用功能以账号当前权益为准。</p>
        <div ref={planRailRef} className="nova-plan-grid">
          {catalog.plans.map((plan) => (
            <Link
              key={plan.groupId}
              to="/pricing"
              className={`nova-plan-card${plan.featured ? " is-featured" : ""}${plan.planCode === "free" ? " is-free" : ""}`}
            >
              <div className="nova-plan-head">
                <h3>{plan.name}</h3>
                <small>{plan.tagline}</small>
              </div>
              <div className="nova-plan-price">
                <strong>{plan.price === null ? "—" : `¥${plan.price}`}</strong>
                <span>{plan.unit}</span>
              </div>
              <ul className="nova-plan-benefits">
                {plan.benefits.map((benefit) => (
                  <li key={benefit}><span className="nova-plan-check"><Check size={12} /></span> {benefit}</li>
                ))}
              </ul>
              <span className="nova-plan-cta">查看定价 <ArrowRight size={14} /></span>
            </Link>
          ))}
        </div>
      </div>
    </section>
  );
}

function DocsSection() {
  return (
    <section className="nova-section nova-section-dark" id="docs">
      <div className="nova-section-inner">
        <div className="nova-section-header centered">
          <h2 className="nova-section-title">文档</h2>
          <p className="nova-section-lead">先读懂，再上手。</p>
        </div>
        <div className="nova-docs-grid">
          {DOC_CARDS.map((doc) => (
            <Link key={doc.href} to={doc.href} className="nova-doc-card">
              <span className="nova-doc-icon"><doc.Icon size={18} /></span>
              <strong>{doc.title}</strong>
              <p>{doc.desc}</p>
              <small>{doc.meta}</small>
              <span className="nova-doc-arrow"><ArrowUpRight size={16} /></span>
            </Link>
          ))}
        </div>
      </div>
    </section>
  );
}

export function Footer() {
  return (
    <footer className="nova-footer">
      <div className="nova-footer-inner">
        <div className="nova-footer-left">
          <SkoobBrand variant="literary" />
          <p className="nova-footer-tagline">焚诀 · 小说 Agent 与知识库</p>
        </div>
        <div className="nova-footer-links">
          <div>
            <h4>产品</h4>
            <a href="#engines" onClick={(e) => { e.preventDefault(); scrollToId("engines"); }}>引擎分工</a>
            <a href="#pipeline" onClick={(e) => { e.preventDefault(); scrollToId("pipeline"); }}>创作工作台</a>
            <Link to="/pricing">定价</Link>
            <Link to="/create">打开 Web 工作台</Link>
          </div>
          <div>
            <h4>文档</h4>
            <Link to="/site/docs/product-manual">产品手册</Link>
            <Link to="/site/docs/user-guide">用户指南</Link>
            <Link to="/site/docs/mcp">MCP 接入</Link>
            <Link to="/site/docs/api">开发者平台</Link>
          </div>
          <div>
            <h4>开源</h4>
            <a href={GITHUB_REPO_URL} target="_blank" rel="noreferrer noopener">GitHub 仓库 <Github size={12} className="inline" /></a>
          </div>
        </div>
      </div>
      <div className="nova-footer-bottom">
        <p>© 2026 Skoob · 焚诀（Burn Art）. All rights reserved.</p>
        <IcpNotice className="nova-footer-icp" />
      </div>
    </footer>
  );
}

function SiteGatewayLink({ className }: { className: string }) {
  return <a href="https://gaotk.com" className={`${className} nova-gateway-link`} target="_blank" rel="noopener noreferrer" aria-label="中转站 GaoTK（在新标签页打开）">
    <img src="/brand/gaotk.svg" alt="" width={20} height={20} />
    <span className="nova-gateway-name">中转站</span><span>GaoTK</span><ArrowUpRight size={12} aria-hidden="true" />
  </a>;
}

export function SiteHomePage() {
  const { theme } = useTheme();
  const videoRef = useRef<HTMLVideoElement>(null);
  const sampleRef = useRef<HTMLCanvasElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const glyphCanvasRef = useRef<HTMLCanvasElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const flameRef = useRef<HTMLCanvasElement>(null);
  const flameVideoRef = useRef<HTMLVideoElement>(null);
  const fxRef = useRef<HTMLCanvasElement>(null);
  const navigate = useNavigate();
  const { locale, setLocale } = useI18n();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const introPhase = useFlameIntro(stageRef, flameRef, flameVideoRef, fxRef);

  // 方块墙书名轮播：天王模板库真实书目优先，离线/为空时兜底首屏种子。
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
    glyphCanvasRef, variant: theme,
  });

  const anchor = (id: string) => (e: React.MouseEvent<HTMLAnchorElement>) => {
    e.preventDefault();
    scrollToId(id);
    setMobileMenuOpen(false);
  };

  const onOpenApp = () => navigate("/create");

  return (
    <div className={`nova-runtime${theme === "dark" ? " dark" : ""}`}>
      {/* 全页背景双层：人脸方块墙（z0，fixed）+ 流体火焰（z1，screen 混合）。
          滚动时两层都不动，半透明 section 从上面滑过。 */}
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
      {/* dormant：背景火团先不出现，由首屏小火人喷出来（见 useFlameIntro） */}
      <FluidFire className="nova-fluid-bg" variant={theme} dormant />
      <canvas ref={glyphCanvasRef} className="nova-wall-glyphs" aria-hidden="true" />
      <nav className="nova-nav">
        <div className="nova-nav-inner">
          <SkoobBrand />

          <div className="nova-nav-links">
            <a href="#engines" className="nova-nav-link" onClick={anchor("engines")}>引擎</a>
            <a href="#pipeline" className="nova-nav-link" onClick={anchor("pipeline")}>流程</a>
            <a href="#pricing" className="nova-nav-link" onClick={anchor("pricing")}>定价</a>
            <Link to="/site/docs" className="nova-nav-link">文档</Link>
            <SiteGatewayLink className="nova-nav-link" />
          </div>

          <div className="nova-nav-actions">
            <ThemeSelect />
            <SiteGatewayLink className="nova-nav-link nova-gateway-mobile" />
            <div className="nova-lang-switch" role="group" aria-label="切换语言">
              <button
                type="button"
                className={locale === "zh" ? "is-active" : ""}
                aria-pressed={locale === "zh"}
                onClick={() => setLocale("zh")}
              >
                中
              </button>
              <button
                type="button"
                className={locale === "en" ? "is-active" : ""}
                aria-pressed={locale === "en"}
                onClick={() => setLocale("en")}
              >
                EN
              </button>
            </div>
            <Button variant="primary" pill className={`nova-primary-btn`} onClick={onOpenApp}>
              开始创作
            </Button>
          </div>

          <button
            type="button"
            className="nova-mobile-toggle"
            onClick={() => setMobileMenuOpen((v) => !v)}
            aria-label="菜单"
          >
            {mobileMenuOpen ? <X size={22} /> : <Menu size={22} />}
          </button>
        </div>

        {mobileMenuOpen && (
          <div className="nova-mobile-menu">
            <a href="#engines" className="nova-mobile-link" onClick={anchor("engines")}>引擎</a>
            <a href="#pipeline" className="nova-mobile-link" onClick={anchor("pipeline")}>流程</a>
            <a href="#pricing" className="nova-mobile-link" onClick={anchor("pricing")}>定价</a>
            <Link to="/site/docs" className="nova-mobile-link">文档</Link>
            <Button variant="primary" pill className="w-full mt-4" onClick={onOpenApp}>
              开始创作
            </Button>
          </div>
        )}
      </nav>

      <section className="nova-hero">
        <div
          ref={stageRef}
          className={`nova-hero-content${introPhase === "play" ? " hero-intro" : ""}${introPhase === "done" ? " is-settled is-smolder" : ""}`}
        >
          <h1 className="nova-hero-brand">焚诀</h1>
          <div className="hero-stage">
            {/* logo 小火人喷火：视频逐帧抠黑底画到画布上（见 useFlameIntro）；
                无 JS / reduced-motion 只显示同源抠好的透明静止图。 */}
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
          <p className="nova-hero-subtitle">小说 Agent 与知识库</p>
          <div className="nova-hero-actions">
            <Button variant="primary" pill className="nova-hero-btn" onClick={onOpenApp}>
              开始创作 <ArrowRight size={16} />
            </Button>
            <DownloadMenu />
            <Link to="/site/docs/api" className="hero-api-link">API 文档 <ArrowUpRight size={14} /></Link>
          </div>
        </div>
        {/* 粒子层排在文案层之后：同为 z 10，后者压上（见 site-home.css .hero-fx） */}
        <canvas ref={fxRef} className="hero-fx" aria-hidden="true" />
      </section>

      <main>
        <EnginesSection />
        <SiteWorkbenchShowcase />
        <PricingSection />
        <DocsSection />
      </main>

      <Footer />
    </div>
  );
}
