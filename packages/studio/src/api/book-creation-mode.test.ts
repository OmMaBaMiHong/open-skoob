/**
 * 创作模式是**书的属性**。
 *
 * 以前它只是入口页的一次路由决策，建完书就丢了——于是作品库里每本书长得
 * 一模一样，点「继续」一律进引导模式的工作台。用剧场建的书打开就变了个样子。
 *
 * 切换规则放在服务端，不靠前端自觉：引导 ↔ 剧场是同一条六步编排的两张皮，
 * 影游不跑六步编排、产出是分支图，不是同一本书的另一种视图。
 */
import { describe, expect, it } from "vitest";
import {
  buildStudioBookConfig, normalizeBookCreationMode, BOOK_CREATION_MODES,
} from "./book-create.js";

const NOW = "2026-09-05T00:00:00.000Z";
const BASE = { title: "潮汐骨骸", genre: "科幻/末世废土" } as const;

describe("建书时把模式定死", () => {
  it("三种模式原样落到 book.json", () => {
    for (const mode of BOOK_CREATION_MODES) {
      expect(buildStudioBookConfig({ ...BASE, creationMode: mode }, NOW).creationMode).toBe(mode);
    }
  });

  it("没传就是引导 —— 它是历史默认", () => {
    expect(buildStudioBookConfig(BASE, NOW).creationMode).toBe("guided");
  });
});

describe("normalizeBookCreationMode", () => {
  it("认得三种模式", () => {
    for (const mode of BOOK_CREATION_MODES) expect(normalizeBookCreationMode(mode)).toBe(mode);
  });

  it("脏值一律落到引导，不抛 —— 老书的字段缺失走的就是这条路", () => {
    for (const bad of [undefined, null, "", "theater", 42, {}, ["guided"]]) {
      expect(normalizeBookCreationMode(bad)).toBe("guided");
    }
  });

  it("「conversation」是历史键名，不要顺手改成 theater", () => {
    // 前端 CreationMode 与已持久化的会话都用这个键；改名要三处一起动。
    expect(BOOK_CREATION_MODES).toContain("conversation");
    expect(normalizeBookCreationMode("conversation")).toBe("conversation");
  });
});
