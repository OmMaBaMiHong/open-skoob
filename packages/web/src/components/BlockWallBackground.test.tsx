import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useBlockWall } from "./BlockWallBackground";

vi.mock("../lib/css-token", () => ({ cssToken: (name: string) => ({
  "--home-wall-bg": "#090a0d", "--home-wall-face-dark": "#11141a",
  "--home-wall-highlight-dark": "#252a33", "--home-wall-edge": "#596474",
  "--home-wall-glyph-dark": "#64d98b", "--home-wall-glyph-glow-dark": "#287044",
  "--home-wall-glyph-stroke-dark": "#07110b",
  "--home-wall-bg-light": "#fafaf8", "--home-wall-face-light": "#f7f7f4",
  "--home-wall-tint-light": "#f9dabf", "--home-wall-edge-light": "#b4afa6",
  "--home-wall-glyph-light": "#948577", "--home-wall-glyph-glow-light": "#d9b69a",
}[name] ?? "") }));

function context() {
  const ctx = {
    fillStyle: "", strokeStyle: "", lineWidth: 1, lineJoin: "miter",
    font: "", textAlign: "", textBaseline: "", ink: [] as string[],
    setTransform: vi.fn(), save: vi.fn(), restore: vi.fn(), scale: vi.fn(),
    drawImage: vi.fn(), fillRect: vi.fn(), strokeRect: vi.fn(), clearRect: vi.fn(),
    beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), closePath: vi.fn(), fill: vi.fn(),
    fillText: vi.fn(), strokeText: vi.fn(), getImageData: vi.fn(),
  };
  ctx.fillText.mockImplementation(() => { ctx.ink.push(ctx.fillStyle); });
  return ctx;
}

let root: Root;
let host: HTMLDivElement;
let frames: Map<number, FrameRequestCallback>;
let contexts: Record<string, ReturnType<typeof context>>;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  frames = new Map();
  let frameId = 0;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.set(++frameId, callback); return frameId;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  vi.spyOn(HTMLMediaElement.prototype, "readyState", "get").mockReturnValue(4);
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  vi.spyOn(HTMLCanvasElement.prototype, "clientWidth", "get").mockReturnValue(600);
  vi.spyOn(HTMLCanvasElement.prototype, "clientHeight", "get").mockReturnValue(400);
  contexts = { sample: context(), wall: context(), glyph: context() };
  let sampleFrame = 0;
  contexts.sample.getImageData.mockImplementation(() => ({
    data: new Uint8ClampedArray(60 * 40 * 4).fill(sampleFrame++ % 2 ? 255 : 0),
  }));
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement) {
    return contexts[this.dataset.layer!] as unknown as CanvasRenderingContext2D;
  });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});

function Wall({ variant }: { variant: "dark" | "light" }) {
  const video = useRef<HTMLVideoElement>(null);
  const sample = useRef<HTMLCanvasElement>(null);
  const wall = useRef<HTMLCanvasElement>(null);
  const glyph = useRef<HTMLCanvasElement>(null);
  useBlockWall(video, sample, wall, { variant, glyphs: "斗破苍穹", glyphCanvasRef: glyph });
  return <><video ref={video} /><canvas ref={sample} data-layer="sample" />
    <canvas ref={wall} data-layer="wall" /><canvas ref={glyph} data-layer="glyph" /></>;
}

async function advance(count: number) {
  await act(async () => {
    for (let i = 0; i < count; i++) {
      const pending = [...frames.values()]; frames.clear();
      pending.forEach(callback => callback(i * 16));
    }
  });
}

it("draws clear green glyphs in the overlay and restores the original light drawing path", async () => {
  await act(async () => root.render(<Wall variant="dark" />));
  await advance(16);
  expect(contexts.wall.fillText.mock.calls.length).toBe(0);
  expect(contexts.glyph.fillText.mock.calls.length).toBeGreaterThan(0);
  expect(contexts.glyph.strokeText.mock.calls.length).toBeGreaterThan(0);
  expect(contexts.glyph.ink.some(ink => ink.startsWith("rgba(100,217,139,") &&
    Number(ink.slice(ink.lastIndexOf(",") + 1, -1)) > 0.85)).toBe(true);

  contexts.glyph.fillText.mockClear(); contexts.wall.ink.length = 0;
  await act(async () => root.render(<Wall variant="light" />));
  await advance(1);
  expect(host.querySelector<HTMLCanvasElement>('[data-layer="glyph"]')!.width).toBe(0);
  expect(contexts.glyph.fillText.mock.calls.length).toBe(0);
  expect(contexts.wall.ink.some(ink => ink.startsWith("rgba(148,133,119,"))).toBe(true);
});
