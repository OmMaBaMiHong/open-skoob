// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SkillInfo } from "../lib/api";
import { SkillMedia, skillMedia } from "./SkillMedia";

let root: Root;
let host: HTMLDivElement;
const skill: SkillInfo = { id: "short-drama-skill", name: "短剧技能" };

async function render(value: SkillInfo, active = false, onRatio = vi.fn()) {
  await act(async () => { root.render(<SkillMedia skill={value} active={active} onRatio={onRatio} />); });
  return onRatio;
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("deduplicates a cover and case by matching URL or shared object key", () => {
  const media = skillMedia({ ...skill, coverUrl: "/same.webp", presentation: { media: [
    { type: "image", url: "/same.webp", objectKey: "case-1" },
    { type: "image", url: "/other-url-same-object.webp", objectKey: "case-1" },
    { type: "image", url: "/separate.webp", objectKey: "case-2" },
  ] } });
  expect(media.imageCandidates.map(item => item.url)).toEqual(["/same.webp", "/separate.webp"]);
});

it("falls through a failed asset cover to its case image and then its video poster", async () => {
  await render({ ...skill, coverUrl: "/expired-cover.webp", presentation: { media: [
    { type: "image", url: "/case.webp", objectKey: "case-image" },
    { type: "video", url: "/case.mp4", posterUrl: "/video-frame.webp", posterKey: "video-frame" },
  ] } });

  let image = host.querySelector<HTMLImageElement>("img")!;
  expect(image.src).toContain("/expired-cover.webp");
  await act(async () => { image.dispatchEvent(new Event("error")); });
  image = host.querySelector<HTMLImageElement>("img")!;
  expect(image.src).toContain("/case.webp");
  expect(host.querySelector(".skill-media__empty")).toBeNull();

  await act(async () => { image.dispatchEvent(new Event("error")); });
  image = host.querySelector<HTMLImageElement>("img")!;
  expect(image.src).toContain("/video-frame.webp");
  expect(host.querySelector(".skill-media__empty")).toBeNull();
});

it("retries the current first candidate when a refreshed signed URL arrives", async () => {
  await render({ ...skill, coverUrl: "/old-signed-cover.webp" });
  let image = host.querySelector<HTMLImageElement>("img")!;
  await act(async () => { image.dispatchEvent(new Event("error")); });
  expect(host.querySelector(".skill-media__empty")?.textContent).toContain("案例暂时无法加载");

  await render({ ...skill, coverUrl: "/refreshed-signed-cover.webp" });
  image = host.querySelector<HTMLImageElement>("img")!;
  expect(image.src).toContain("/refreshed-signed-cover.webp");
  expect(host.querySelector(".skill-media__empty")).toBeNull();
});

it("decodes a video-only first frame while paused and plays only when hovered", async () => {
  const onRatio = await render({ ...skill, presentation: { media: [
    { type: "video", url: "/case.mp4", width: 1920, height: 1080 },
  ] } });
  const video = host.querySelector<HTMLVideoElement>("video")!;
  expect(video.preload).toBe("auto");
  expect(video.poster).toBe("");
  expect(video.paused).toBe(true);
  expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();

  Object.defineProperties(video, { videoWidth: { configurable: true, value: 1920 }, videoHeight: { configurable: true, value: 1080 } });
  await act(async () => { video.dispatchEvent(new Event("loadeddata")); });
  expect(onRatio).toHaveBeenCalledWith(16 / 9);
  expect(video.paused).toBe(true);

  await render({ ...skill, presentation: { media: [{ type: "video", url: "/case.mp4", width: 1920, height: 1080 }] } }, true);
  expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1);
  await render({ ...skill, presentation: { media: [{ type: "video", url: "/case.mp4", width: 1920, height: 1080 }] } }, false);
  expect(HTMLMediaElement.prototype.pause).toHaveBeenCalled();
});

it("keeps a loaded poster visible when a hovered video has not produced its first frame", async () => {
  await render({ ...skill, coverUrl: "/cover.webp", presentation: { media: [
    { type: "video", url: "/case.mp4", width: 1920, height: 1080 },
  ] } }, true);
  let video = host.querySelector<HTMLVideoElement>("video")!;
  expect(video.classList.contains("has-poster")).toBe(true);
  expect(video.classList.contains("is-active")).toBe(false);

  Object.defineProperties(video, { videoWidth: { configurable: true, value: 1920 }, videoHeight: { configurable: true, value: 1080 } });
  await act(async () => { video.dispatchEvent(new Event("loadeddata")); });
  video = host.querySelector<HTMLVideoElement>("video")!;
  expect(video.classList.contains("is-active")).toBe(true);
  expect(host.querySelector("img")?.getAttribute("src")).toBe("/cover.webp");
});

it("does not autoplay or reveal moving video when reduced motion is requested", async () => {
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: true })));
  await render({ ...skill, presentation: { media: [
    { type: "video", url: "/case.mp4", width: 1920, height: 1080 },
  ] } }, true);
  const video = host.querySelector<HTMLVideoElement>("video")!;
  expect(video.classList.contains("is-active")).toBe(false);
  expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();
  expect(HTMLMediaElement.prototype.pause).toHaveBeenCalled();
});

it("keeps an already decoded video ready when only its cover URL changes", async () => {
  const presentation = { media: [{ type: "video" as const, url: "/case.mp4" }] };
  await render({ ...skill, coverUrl: "/old-cover.webp", presentation }, true);
  const video = host.querySelector<HTMLVideoElement>("video")!;
  Object.defineProperty(video, "readyState", { configurable: true, value: 4 });
  await act(async () => { video.dispatchEvent(new Event("loadeddata")); });
  await render({ ...skill, coverUrl: "/new-cover.webp", presentation }, true);
  expect(host.querySelector("video")).toBe(video);
  expect(video.classList.contains("is-active")).toBe(true);
});

it("distinguishes a skill with no media from saved media that fails to load", async () => {
  await render(skill);
  expect(host.querySelector(".skill-media__empty")?.textContent).toContain("待添加案例封面");

  await render({ ...skill, coverUrl: "/broken.webp" });
  await act(async () => { host.querySelector("img")!.dispatchEvent(new Event("error")); });
  expect(host.querySelector(".skill-media__empty")?.textContent).toContain("案例暂时无法加载");
  expect(host.querySelector(".skill-media__empty")?.textContent).not.toContain("待添加案例封面");
});
