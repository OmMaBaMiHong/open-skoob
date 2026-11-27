// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { SkillFormModal, parseSkillMarkdown } from "./SkillFormModal";
const create = vi.hoisted(() => vi.fn().mockResolvedValue({}));
const update = vi.hoisted(() => vi.fn().mockResolvedValue({}));
vi.mock("../lib/api", () => ({ createSkill: create, updateSkill: update }));
it("creates a custom-ID adviser with explicit purpose and imports the same metadata", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    await act(async () => root.render(<SkillFormModal onClose={vi.fn()} onSaved={vi.fn()} />));
    expect(host.querySelector('option[value="builtin"]')).toBeNull();
    expect(host.querySelector('option[value="external"]')).toBeNull();
    const fill = async (selector: string, value: string) => act(async () => {
      const input = host.querySelector(selector)!;
      Object.getOwnPropertyDescriptor(input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await fill('input[placeholder="如：武侠打斗写法"]', "对白顾问");
    await fill('.sfm-row:nth-child(2) input', "dialogue-advisor");
    await fill("textarea", "只依据已有剧情给出对白建议。");
    await act(async () => { const select = host.querySelector("select")!; select.value = "strategist"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await act(async () => [...host.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === "创建技能")!.click());
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ id: "dialogue-advisor", catalogGroup: "strategist", name: "对白顾问" }));
    expect(parseSkillMarkdown('---\nname: 顾问\ncatalogGroup: strategist\n---\n正文')).toMatchObject({ catalogGroup: "strategist", body: "正文" });
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("imports independent domain, scene and media metadata without using the name as classification", () => {
  expect(parseSkillMarkdown('---\nname: 灯光方案\ncreationDomains: ["short_drama","motion_comic"]\napplicationScenes: ["ecommerce","self_media"]\ntriggers: ["布光","视觉"]\npresentation: {"media":[{"type":"video","url":"https://example.test/demo.mp4"}]}\n---\n正文')).toMatchObject({
    name: "灯光方案", creationDomains: ["short_drama", "motion_comic"], applicationScenes: ["ecommerce", "self_media"], triggers: "布光, 视觉",
    presentation: { media: [{ type: "video", url: "https://example.test/demo.mp4" }] },
  });
});

it("edits public image links while retaining stored images, video metadata and poster references", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  update.mockClear();
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  const initial = { id: "saved-method", assetId: "321", name: "已有方法", whenToUse: "分镜完成后", description: "", triggers: "", body: "保留既有内容。",
    presentation: { media: [
      { type: "image" as const, objectKey: "skills/321/original.png", url: "https://signed.test/image?expires=1", width: 800, height: 1200 },
      { type: "image" as const, url: "https://public.test/old.jpg" },
      { type: "video" as const, objectKey: "skills/321/demo.mp4", url: "https://signed.test/video?expires=1", posterKey: "skills/321/poster.jpg", posterUrl: "https://signed.test/poster?expires=1", width: 1920, height: 1080 },
    ] } };
  try {
    await act(async () => root.render(<SkillFormModal initial={initial} onClose={vi.fn()} onSaved={vi.fn()} />));
    const images = host.querySelector<HTMLTextAreaElement>('[aria-label="案例图片地址"]')!;
    const video = host.querySelector<HTMLInputElement>('[aria-label="案例视频地址"]')!;
    expect(images.value).toBe("https://public.test/old.jpg");
    expect(video.value).toBe("");
    expect(host.textContent).toContain("已保存的案例原件");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(images, "https://public.test/new.jpg");
      images.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => [...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "保存修改")!.click());
    expect(update).toHaveBeenCalledWith("saved-method", expect.objectContaining({ presentation: { media: [
      { type: "image", objectKey: "skills/321/original.png", url: undefined, width: 800, height: 1200 },
      { type: "video", objectKey: "skills/321/demo.mp4", url: undefined, posterKey: "skills/321/poster.jpg", posterUrl: undefined, width: 1920, height: 1080 },
      { type: "image", url: "https://public.test/new.jpg" },
    ] } }));
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("imports multi-output applicability explicitly and never derives it from case media", () => {
  expect(parseSkillMarkdown('---\nname: 多媒介方法\noutputModalities: ["text","audio"]\npresentation: {"media":[{"type":"video","url":"https://case.test/demo.mp4"}]}\n---\n正文').outputModalities).toEqual(["text", "audio"]);
  expect(parseSkillMarkdown('---\nname: 视频案例\npresentation: {"media":[{"type":"video","url":"https://case.test/demo.mp4"}]}\n---\n正文').outputModalities).toBeUndefined();
});
