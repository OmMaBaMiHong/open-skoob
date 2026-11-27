import { expect, it } from "vitest";
import { intentOptions } from "./intent-options";

it("recognizes letter-colon options as modes instead of labels A and B", () => {
  expect(intentOptions("请选择：\n\n- A：续写：保留世界\n- B：魔改：换设定").map(({label,mode})=>({label,mode})))
    .toEqual([{label:"A 续写",mode:"sequel"},{label:"B 魔改",mode:"remold"}]);
});

it("reads numbered Markdown choices through the same parser as bullet choices", () => {
  expect(intentOptions("候选方向：\n\n1. 殡葬业：夜班\n2. 直播禁区：开播").map(x=>x.label)).toEqual(["殡葬业","直播禁区"]);
  expect(intentOptions("请选择：\n\n- 续写：保留世界\n- 魔改：换设定").map(x=>x.mode)).toEqual(["sequel","remold"]);
});

it("leaves non-Markdown prose as text instead of rewriting it into a second choice syntax", () => {
  expect(intentOptions("候选方向：\n\n1、殡葬业：夜班\n2、直播禁区：开播")).toEqual([]);
  expect(intentOptions("请选择：\n\nA. 续写：保留世界\nB. 魔改：换设定")).toEqual([]);
});

it("supports the fifth E mode and distinguishes fanfic from sequel", () => {
  expect(intentOptions("请选择二创模式：\n\n- A. 续作：沿用原作主线\n- E. 同人：从指定分歧点展开支线").map(x => x.mode))
    .toEqual(["sequel", "fanfic"]);
  expect(intentOptions("请选择：\n\n- 续作：沿用原作主线\n- 同人续作：从某角色视角展开支线").map(x => x.mode))
    .toEqual(["sequel", "fanfic"]);
});

it("does not turn numbered background facts into choices", () => {
  expect(intentOptions("母本资料：\n\n1. 角色：接运工\n2. 地点：殡仪馆")).toEqual([]);
});


it("recognizes the real fanfic question ending in 可选 without inventing choices from facts", () => {
  expect(intentOptions("**你要写谁的那一面？** 母本停在第13章。可选：\n\n1. **厉千绝视角**：保下韩安\n2. **赵铁头视角**：送药").map(x => x.label)).toEqual(["厉千绝视角", "赵铁头视角"]);
});


it("extracts the four nested modes from the reported reply without its surrounding fields", () => {
  const options = intentOptions(`请补上这几点，我就能直接给你出确认卡（而不是再问一轮）

1. 二创模式（四选一）：
   - 续作：接母本终局往下写
   - 魔改：留世界与武道体系，换主角、换剧情
   - 融合：与另一本母本合并
   - 同人：沿用母本正史人物世界，写时间点上的独立支线
2. 新书的方向：主角是谁、开局处境、核心冲突。
3. 可选：书名倾向、平台、目标章数与单章字数。`);
  expect(options.map(({ label, mode }) => ({ label, mode }))).toEqual([
    { label: "续作", mode: "sequel" }, { label: "魔改", mode: "remold" },
    { label: "融合", mode: "mixed" }, { label: "同人", mode: "fanfic" },
  ]);
  expect(options[2].text).toBe("融合：与另一本母本合并");
});

it("uses nested custom choices but leaves nested source facts alone", () => {
  expect(intentOptions("1. 主角开局选哪个？\n   - 卧底：潜入敌营\n   - 逃亡：被组织追杀\n2. 平台：起点").map(x => x.label))
    .toEqual(["卧底", "逃亡"]);
  expect(intentOptions("母本资料：\n\n1. 人物资料：\n   - 姓名：韩安\n   - 职业：文吏\n2. 地点：镇凶司")).toEqual([]);
});
