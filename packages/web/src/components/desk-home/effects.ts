/**
 * 客户端书房的动效工具：WebGL 着色器背景、悬停 3D 倾斜、点击涟漪。
 * 统一遵守「减少动态效果」：开启时着色器只画一帧、倾斜与涟漪不触发。
 */
import { useEffect, type MouseEvent, type RefObject } from "react";

export const reducedMotion = () => typeof matchMedia !== "undefined" && matchMedia("(prefers-reduced-motion: reduce)").matches;

const NOISE = "float h(vec2 p){return fract(sin(dot(p,vec2(127.1,311.7)))*43758.5453);}float n(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);return mix(mix(h(i),h(i+vec2(1,0)),f.x),mix(h(i+vec2(0,1)),h(i+vec2(1,1)),f.x),f.y);}float fbm(vec2 p){float v=0.,a=.5;for(int i=0;i<5;i++){v+=a*n(p);p*=2.;a*=.5;}return v;}";

/** 剧场追光：暗底 + 烟雾 + 跟随鼠标的焚橙光束。 */
export const SPOTLIGHT = NOISE + "void main(){vec2 uv=gl_FragCoord.xy/r;float d=distance(uv,m);float smoke=fbm(uv*3.+vec2(t*.05,-t*.08));float beam=smoothstep(.75,.0,d)*(.55+.45*smoke);vec3 col=vec3(.11,.09,.08)+vec3(.93,.35,.12)*beam*.55+vec3(.9,.6,.3)*pow(smoke,3.)*.12;gl_FragColor=vec4(col,1);}";
/** 模板区极光：浅青与暖杏色缓慢流动。 */
export const AURORA = NOISE + "void main(){vec2 uv=gl_FragCoord.xy/r;float f=fbm(vec2(uv.x*2.+t*.06,uv.y*3.-t*.04));float g=smoothstep(.35,.85,f+.25*(1.-distance(uv,m)));vec3 c=mix(vec3(1.),vec3(.62,.9,.84),g);c=mix(c,vec3(.99,.84,.75),smoothstep(.6,1.,f)*.5);gl_FragColor=vec4(c,1);}";

/** 在 canvas 上跑一段片元着色器；uniform：r 分辨率、t 秒、m 鼠标（0..1，缓动跟随）。 */
export function useShader(ref: RefObject<HTMLCanvasElement | null>, frag: string) {
  useEffect(() => {
    const canvas = ref.current;
    const gl = canvas?.getContext("webgl", { premultipliedAlpha: false, antialias: false, preserveDrawingBuffer: true });
    if (!canvas || !gl || gl.isContextLost()) return;
    const compile = (type: number, src: string) => { const shader = gl.createShader(type)!; gl.shaderSource(shader, src); gl.compileShader(shader); return shader; };
    const program = gl.createProgram()!;
    gl.attachShader(program, compile(gl.VERTEX_SHADER, "attribute vec2 p;void main(){gl_Position=vec4(p,0,1);}"));
    gl.attachShader(program, compile(gl.FRAGMENT_SHADER, "precision mediump float;uniform vec2 r;uniform float t;uniform vec2 m;" + frag));
    gl.linkProgram(program); gl.useProgram(program);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(program, "p"); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    const ur = gl.getUniformLocation(program, "r"), ut = gl.getUniformLocation(program, "t"), um = gl.getUniformLocation(program, "m");
    const still = reducedMotion();
    let mx = .3, my = .2, tx = .3, ty = .2, frame = 0;
    const host = canvas.parentElement!;
    const move = (e: PointerEvent) => { const b = canvas.getBoundingClientRect(); tx = (e.clientX - b.left) / b.width; ty = 1 - (e.clientY - b.top) / b.height; };
    const leave = () => { tx = .3; ty = .2; };
    host.addEventListener("pointermove", move); host.addEventListener("pointerleave", leave);
    const fit = () => { canvas.width = Math.max(1, canvas.clientWidth * devicePixelRatio); canvas.height = Math.max(1, canvas.clientHeight * devicePixelRatio); gl.viewport(0, 0, canvas.width, canvas.height); };
    const resize = new ResizeObserver(fit); resize.observe(canvas); fit();
    const start = performance.now();
    const draw = () => {
      mx += (tx - mx) * .06; my += (ty - my) * .06;
      gl.uniform2f(ur, canvas.width, canvas.height); gl.uniform1f(ut, still ? 0 : (performance.now() - start) / 1000); gl.uniform2f(um, mx, my);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      if (!still && !document.hidden) frame = requestAnimationFrame(draw); else if (!still) frame = window.setTimeout(draw, 500) as unknown as number;
    };
    draw();
    return () => { cancelAnimationFrame(frame); clearTimeout(frame); resize.disconnect(); host.removeEventListener("pointermove", move); host.removeEventListener("pointerleave", leave); };
  }, [ref, frag]);
}

/** 悬停 3D 倾斜 + 高光；离开回弹。绑定到外层，变换作用在 .dh-tilt 子元素上。 */
export const tilt = {
  onMouseMove(e: MouseEvent<HTMLElement>) {
    if (reducedMotion()) return;
    const target = e.currentTarget.querySelector<HTMLElement>(".dh-tilt"); if (!target) return;
    const b = target.getBoundingClientRect(); const x = (e.clientX - b.left) / b.width, y = (e.clientY - b.top) / b.height;
    target.style.transform = `rotateY(${(x - .5) * 18}deg) rotateX(${(.5 - y) * 14}deg) translateZ(14px) scale(1.04)`;
    target.style.setProperty("--gx", `${x * 100}%`); target.style.setProperty("--gy", `${y * 100}%`);
  },
  onMouseLeave(e: MouseEvent<HTMLElement>) {
    const target = e.currentTarget.querySelector<HTMLElement>(".dh-tilt"); if (target) target.style.transform = "";
  },
};

/** 点击涟漪：在元素内从点击点扩散一圈焚橙。 */
export function ripple(e: MouseEvent<HTMLElement>, el: HTMLElement = e.currentTarget) {
  if (reducedMotion()) return;
  const b = el.getBoundingClientRect(), d = Math.max(b.width, b.height), dot = document.createElement("span");
  dot.className = "dh-ripple";
  dot.style.cssText = `width:${d}px;height:${d}px;left:${e.clientX - b.left - d / 2}px;top:${e.clientY - b.top - d / 2}px`;
  el.appendChild(dot); window.setTimeout(() => dot.remove(), 600);
}
