import { useEffect, useRef } from "react";
import { Link } from "react-router-dom";

/**
 * 工作台顶栏的两个角色图标（2026-09-23 改版，原型见
 * design/candidate-styles/20260923-wb-toolbar-icons/）：
 *
 * - LiaoyuanToggle：「燎原」一路到底开关。造型 = logo「吃书的火花」小火人本尊
 *   （/brand/b-spark-mascot-color.svg 原路径内联，只加动效）：
 *   点亮时晃身子、眨眼、翻书、冒火星；熄火时变灰耷拉、冒 zzz。
 * - TheaterMasks：剧场模式入口。三张矢量脸谱（红·蓝·金各占一色），
 *   每次变脸三张从左到右依次翻面、颜色顺次轮换——川剧变脸的利落劲。
 *
 * 两个入口的说明都走 .tipbox 即时浮层（悬停 ~60ms 即出），不用原生 title。
 * 动画全部尊重系统「减弱动态效果」：命中时定格静态（状态色仍区分开/关）。
 */

const LIAOYUAN_TIP_ON =
  "已点亮：六步连烧——意图卡、大纲、正文一路跑完，不再逐步停下等你确认。点一下熄火，恢复逐步把关。";
const LIAOYUAN_TIP_OFF =
  "点一下「燎原」，从当前这一步起一路烧到底：不再每步停下等确认，跑完直接见成品。";

/** logo「吃书的火花」原路径，填充色走 tokens（.wb-mk-*）。 */
function Mascot() {
  return (
    <svg className="wb-mk" viewBox="0 0 512 512" aria-hidden="true">
      <path
        className="wb-mk-body"
        d="M310 30c-36 51 28 65 66 108 37 41 42 98 18 142-10 19-25 29-37 43-12 16-14 40-25 58l15 39c5 13-2 21-16 21h-39c-10 0-16-5-17-14l-2-22c-25 8-58 8-81 0l-3 22c-1 9-7 14-17 14h-37c-14 0-21-8-16-21l13-36c-31-30-43-60-35-95-35-41-31-88-6-125 0 32 23 38 35 17 14-26-26-55 6-94-3 37 40 58 66 44 26-14 10-54 112-101Z"
      />
      <ellipse className="wb-mk-eye" cx="341" cy="206" rx="11" ry="18" />
      <path
        className="wb-mk-paper"
        d="M290 241c19-5 40 14 73 4 11-3 16 1 14 12-7 34-35 52-66 39-28-12-36-42-21-55Z"
      />
      <path
        className="wb-mk-ink"
        d="M298 253c18 0 39 10 66 3-8 24-29 35-48 27-13-5-21-18-18-30Z"
      />
      <g className="wb-mk-arm">
        <path
          className="wb-mk-paper"
          d="M302 274q38-5 65 27 28-22 65-21l-11 29-56 17-68-28Z"
        />
        <path
          className="wb-mk-body wb-mk-outline"
          strokeWidth={9}
          strokeLinejoin="round"
          d="m300 291 63 24-10 89-77-32 24-81Zm63 24 92-31-18 87-84 33 10-89Z"
        />
        <path
          className="wb-mk-body wb-mk-outline"
          strokeWidth={8}
          strokeLinecap="round"
          d="M214 315c15 13 30 13 44 0 13-12 31-9 35 5 6 21-10 42-36 47-13 2-23 0-34-5"
        />
        <ellipse
          className="wb-mk-body wb-mk-outline"
          strokeWidth={7}
          cx="446"
          cy="330"
          rx="14"
          ry="19"
          transform="rotate(16 446 330)"
        />
      </g>
      <g className="wb-mk-zzz" aria-hidden="true">
        <text className="wb-mk-z1" x="398" y="112" fontSize="64">z</text>
        <text className="wb-mk-z2" x="446" y="64" fontSize="50">z</text>
      </g>
      <circle className="wb-mk-spark" cx="200" cy="86" r="16" style={{ "--sx": "-56px" } as React.CSSProperties} />
      <circle className="wb-mk-spark wb-mk-spark-2" cx="152" cy="150" r="12" style={{ "--sx": "-72px" } as React.CSSProperties} />
      <circle className="wb-mk-spark wb-mk-spark-3" cx="258" cy="46" r="11" style={{ "--sx": "36px" } as React.CSSProperties} />
    </svg>
  );
}

export function LiaoyuanToggle({
  on,
  disabled,
  onChange,
}: {
  readonly on: boolean;
  readonly disabled: boolean;
  readonly onChange: (on: boolean) => void;
}) {
  /*
   * 两态直说：自动（一路到底）/ 逐步（每步停下确认）。
   * 原来是小火人图标 + 「燎原」——看不出是开关、也不知道开着意味着什么。
   * 状态文案本身就是开关的读数，图标不再需要（下方 Mascot 原画暂留未引用）。
   */
  return (
    <label
      className={`wb-liaoyuan tip${on ? " is-on" : ""}${disabled ? " is-busy" : ""}`}
    >
      <input
        type="checkbox"
        className="wb-liaoyuan-input"
        checked={on}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span className="wb-liaoyuan-name">{on ? "自动" : "逐步"}</span>
      <span className="tipbox" role="tooltip">
        <b>{on ? "自动 · 一路到底" : "逐步 · 每步确认"}</b>
        {on ? LIAOYUAN_TIP_ON : LIAOYUAN_TIP_OFF}
      </span>
    </label>
  );
}

/**
 * 「推演」状态标：仿真模式的书在顶栏常亮（天机盘，只读不可点）。
 * 快速直出的书不渲染；中途不可切换模式，标只负责「看得见」。
 */
export function TuiyanBadge({ visible }: { readonly visible: boolean }) {
  if (!visible) return null;
  return (
    <span className="wb-ty tip">
      <span className="wb-ty-slot" aria-hidden="true">
        <svg viewBox="0 0 32 32">
          <circle className="wb-ty-outer" cx="16" cy="16" r="13" strokeDasharray="3.4 4.2" />
          <circle className="wb-ty-inner" cx="16" cy="16" r="7.2" strokeDasharray="2.2 3.4" />
          <path
            className="wb-ty-star"
            d="M16 11.4 L17.3 14.7 L20.6 16 L17.3 17.3 L16 20.6 L14.7 17.3 L11.4 16 L14.7 14.7 Z"
          />
        </svg>
      </span>
      推演
      <span className="tipbox" role="tooltip">
        <b>推演 · 天衍世界仿真</b>
        本书为仿真模式：大纲、每卷、每章动笔前都会先跑天衍世界推演，为情节提供冲突与事件素材。
      </span>
    </span>
  );
}

/* ── 三张脸谱 ── */

const MASK_PAINTS = [
  "var(--mask-red)",
  "var(--mask-blue)",
  "var(--mask-gold)",
] as const;

function MaskFace({ paint }: { readonly paint: string }) {
  return (
    <>
      <path
        className="wb-mask-face"
        style={{ fill: paint }}
        d="M11 1 C16.2 1 19.6 4.8 19.2 10 C18.8 15.4 15.4 19.8 11 20.8 C6.6 19.8 3.2 15.4 2.8 10 C2.4 4.8 5.8 1 11 1 Z"
      />
      <path
        className="wb-mask-mark"
        fill="none"
        strokeWidth={1.5}
        strokeLinecap="round"
        d="M6.4 8.2 C7.4 6.9 9.2 6.8 10.2 7.9 M11.8 7.9 C12.8 6.8 14.6 6.9 15.6 8.2"
      />
      <circle className="wb-mask-mark" cx="8" cy="11" r="1.2" />
      <circle className="wb-mask-mark" cx="14" cy="11" r="1.2" />
      <path
        className="wb-mask-mark"
        fill="none"
        strokeWidth={1.5}
        strokeLinecap="round"
        d="M8.2 14.8 C9.6 16.2 12.4 16.2 13.8 14.8"
      />
    </>
  );
}

/**
 * 三张脸谱的变脸：rot 每加一格，三张脸的颜色顺次轮换；
 * 翻面是「压扁→换色→弹开」的 WAAPI，从左到右每张错开 80ms。
 */
export function TheaterMasks({ to }: { readonly to: string }) {
  const boxRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const faces = Array.from(box.querySelectorAll<SVGPathElement>(".wb-mask-face"));
    const groups = Array.from(box.querySelectorAll<SVGGElement>(".wb-mask-flip"));
    if (faces.length !== 3 || groups.length !== 3) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

    let rot = 0;
    let busy = false;
    const swap = () => {
      if (busy) return;
      busy = true;
      rot = (rot + 1) % 3;
      groups.forEach((g, i) => {
        window.setTimeout(() => {
          const squash = g.animate(
            [
              { transform: "scaleY(1) scaleX(1)" },
              { transform: "scaleY(0.08) scaleX(1.22)" },
            ],
            { duration: 100, easing: "ease-in", fill: "forwards" },
          );
          squash.onfinish = () => {
            faces[i].style.fill = MASK_PAINTS[(i + rot) % 3];
            const pop = g.animate(
              [
                { transform: "scaleY(0.08) scaleX(1.22)" },
                { transform: "scaleY(1) scaleX(1)" },
              ],
              { duration: 170, easing: "cubic-bezier(.34,1.56,.64,1)", fill: "forwards" },
            );
            pop.onfinish = () => {
              pop.cancel();
              if (i === groups.length - 1) busy = false;
            };
          };
        }, i * 80);
      });
    };
    const timer = window.setInterval(swap, 2800);
    box.addEventListener("mouseenter", swap);
    return () => {
      window.clearInterval(timer);
      box.removeEventListener("mouseenter", swap);
    };
  }, []);

  return (
    <Link to={to} className="wb-switch wb-theater tip">
      <span className="wb-masks" ref={boxRef} aria-hidden="true">
        <svg viewBox="0 0 46 30">
          <g transform="translate(0.5,5.5) rotate(-10 10 10.5) scale(.92)">
            <g className="wb-mask-flip">
              <MaskFace paint={MASK_PAINTS[0]} />
            </g>
          </g>
          <g transform="translate(24.5,5.5) rotate(10 10 10.5) scale(.92)">
            <g className="wb-mask-flip">
              <MaskFace paint={MASK_PAINTS[1]} />
            </g>
          </g>
          <g transform="translate(12.5,0)">
            <g className="wb-mask-flip">
              <MaskFace paint={MASK_PAINTS[2]} />
            </g>
          </g>
        </svg>
      </span>
      剧场
      <span className="tipbox tipbox-right" role="tooltip">
        <b>剧场模式</b>
        换到大幕那边：看六师仿真的对话实况与回放；本页照常写作，随时切回来。
      </span>
    </Link>
  );
}
