import { describe, expect, it } from "vitest";
import { escapeControlCharsInJsonStrings, parseModelJson , tryParseModelJson, extractModelJsonText } from "../utils/model-json.js";

describe("模型 JSON 容错", () => {
  it("修复字符串里的裸换行——线上《万鬼复苏》大纲前仿真就挂在这", () => {
    const raw = '{"action":"create_post","content":"第一行\n第二行","post_id":"p1"}';
    expect(() => JSON.parse(raw)).toThrow();
    expect(parseModelJson(raw)).toEqual({ action: "create_post", content: "第一行\n第二行", post_id: "p1" });
  });

  it.each([
    ["制表符", "a\tb"],
    ["回车", "a\rb"],
    ["其他控制字符", "a\u0007b"],
  ])("修复字符串里的%s", (_label, value) => {
    const parsed = parseModelJson<{ v: string }>(`{"v":"${value}"}`);
    expect(parsed.v).toBe(value);
  });

  it("不动结构位置的空白，也不重复转义已有的转义序列", () => {
    const valid = '{\n  "a": "已转义\\n换行",\n  "b": "引号 \\" 在内"\n}';
    expect(escapeControlCharsInJsonStrings(valid)).toBe(valid);
    expect(parseModelJson(valid)).toEqual({ a: "已转义\n换行", b: '引号 " 在内' });
  });

  it("修不好的照抛——不补括号、不猜字段", () => {
    expect(() => parseModelJson('{"a":')).toThrow();
    expect(() => parseModelJson("not json at all")).toThrow();
  });

  it("合法输入原样通过", () => {
    expect(parseModelJson('{"a":1,"b":[1,2],"c":null}')).toEqual({ a: 1, b: [1, 2], c: null });
  });
});

describe("统一模型 JSON 解析（2026-09-24）", () => {
  it("剥掉开头的思考块（闭合与未闭合）", () => {
    expect(parseModelJson("<think>\n先想想 {x}\n</think>\n{\"a\":1}")).toEqual({ a: 1 });
    expect(parseModelJson("<think>\nThe user wants JSON.\n{\"a\":1}")).toEqual({ a: 1 });
  });
  it("任意位置的代码块围栏与前后说明文字", () => {
    expect(parseModelJson("好的，结果如下：\n```json\n{\"a\":[1,2]}\n```\n希望有帮助")).toEqual({ a: [1, 2] });
    expect(parseModelJson("结果是 {\"a\":\"含 } 的字符串\"} 以上")).toEqual({ a: "含 } 的字符串" });
    expect(parseModelJson("[{\"a\":1}] trailing")).toEqual([{ a: 1 }]);
  });
  it("窄范围修复：尾逗号、全角引号、裸换行", () => {
    expect(parseModelJson("{\"a\":[1,2,],}")).toEqual({ a: [1, 2] });
    expect(parseModelJson("{“a”:1,}")).toEqual({ a: 1 });
    expect(parseModelJson("{\"a\":\"第一行\n第二行\"}")).toEqual({ a: "第一行\n第二行" });
  });
  it("preserves unescaped dialogue quotes inside a complete synopsis", () => {
    const synopsis = '镜中传来一句："救我……"声音转瞬即逝。\n他等到天亮。';
    const raw = '{"synopsis":"' + synopsis + '","selectedTitle":"镜中回合","relations":[]}';
    expect(() => JSON.parse(raw)).toThrow();
    expect(parseModelJson(raw)).toEqual({ synopsis, selectedTitle: "镜中回合", relations: [] });
    expect(() => parseModelJson(raw.slice(0, -1))).toThrow();
  });
  it("修不好就抛原始错误，tryParseModelJson 返回 undefined", () => {
    expect(() => parseModelJson("{\"a\":")).toThrow(SyntaxError);
    expect(tryParseModelJson("完全不是 JSON")).toBeUndefined();
  });
  it("extractModelJsonText 对普通 JSON 不做改动", () => {
    expect(extractModelJsonText("  {\"a\":1}  ")).toBe("{\"a\":1}");
  });
});


describe("JSON values are preserved before wrapper extraction", () => {
  it("prefers the complete root over a code fence inside a string value", () => {
    const value = { before: "完整前文", storyOverview: '前文\n```json\n{"inner":"保留"}\n```\n后文', after: "完整后文" };
    const raw = JSON.stringify(value);
    expect(extractModelJsonText(raw)).toBe(raw);
    expect(parseModelJson(raw)).toEqual(value);
    expect(parseModelJson("```json\n" + raw + "\n```")).toEqual(value);
  });
  it("does not recover an inner fenced object from an unfinished root", () => {
    const raw = '{"storyOverview":' + JSON.stringify('前\n```json\n{"inner":true}\n```\n后');
    expect(() => parseModelJson(raw)).toThrow();
  });
});
