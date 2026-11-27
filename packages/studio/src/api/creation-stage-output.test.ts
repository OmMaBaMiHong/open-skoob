import { expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { StepOutput } from "../../../web/src/components/StepOutput";

it("shows all current-volume directories without presenting an unexpanded chapter as a scene outline", () => {
  const cycles = [
    { cycle: { title: "过河", chapter_range: "1-1", cycle_goal: "交换地图" }, chapters: [{ chapter_num: 1, title: "渡口", summary: "以秘密换取地图" }], active_chapter: { title: "渡口", scenes: [] } },
    { cycle: { title: "入城", chapter_range: "2-2", cycle_goal: "寻找入口" }, chapters: [{ chapter_num: 2, title: "暗门", summary: "借助地图进入下城" }], active_chapter: { title: "暗门", scenes: [] } },
  ];
  const html = renderToStaticMarkup(createElement(StepOutput, { type: "chapter_plan", output: { ...cycles[0], volumePlan: { cycles } } }));
  expect(html).toContain("以秘密换取地图");
  expect(html).toContain("借助地图进入下城");
  expect(html).not.toContain("当前章纲");
  expect(html).not.toContain("其他产出");
});
