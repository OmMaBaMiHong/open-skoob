import { expect, it } from "vitest";
import { CREATE_RESOURCES, appendCreationSeed, createResourceFromQuery, createResourceHref } from "./create-resources";
it("all six sources have refreshable links without changing the current form", () => {
  for (const resource of CREATE_RESOURCES) {
    const href = createResourceHref(resource.key, "?intent=deconstruct&template=real-book");
    const query = new URL(href, "https://skoob.cc").searchParams;
    expect(createResourceFromQuery(query)).toBe(resource.key);
    expect(query.get("intent")).toBe("deconstruct");
    expect(query.get("template")).toBe("real-book");
  }
  expect(createResourceFromQuery(new URLSearchParams("intent=deconstruct"))).toBe("book");
  expect(createResourceFromQuery(new URLSearchParams("tianmo=invalid"))).toBe("hot");
});
it("adds selected material without replacing work, duplicating it, or trimming the draft", () => {
  const draft = "我的人物设定\n未完成的段落  ";
  expect(appendCreationSeed(draft, "新方向")).toBe(`${draft}\n\n新方向`);
  expect(appendCreationSeed(draft, " ")).toBe(draft);
  expect(appendCreationSeed("", "新方向")).toBe("新方向");
  const withSeed = appendCreationSeed(draft, "新方向");
  expect(appendCreationSeed(withSeed, "新方向")).toBe(withSeed);
});
