import { describe, expect, it } from "vitest";
import { createLeadingThinkTagStripper, stripLeadingThinkBlock, stripThinkBeforeJson } from "../llm/think-tag-stripper.js";

describe("stripLeadingThinkBlock", () => {
  it("strips a complete leading <think> block and following whitespace", () => {
    expect(stripLeadingThinkBlock("<think>推理</think>\n\n正文开始。")).toBe("正文开始。");
  });

  it("strips a leading block preceded by whitespace", () => {
    expect(stripLeadingThinkBlock("\n  <think>推理</think>正文")).toBe("正文");
  });

  it("leaves mid-text <think> occurrences untouched", () => {
    const text = "正文里介绍 <think> 标签的用法。";
    expect(stripLeadingThinkBlock(text)).toBe(text);
  });

  it("does not expose an unterminated leading reasoning block as body text", () => {
    expect(stripLeadingThinkBlock("<think>推理到一半被截断")).toBe("");
  });

  it("preserves a JSON answer after an unterminated leading reasoning block", () => {
    expect(stripLeadingThinkBlock('<think>推理到一半\n{"ok":true}')).toBe('{"ok":true}');
  });

  it("normalizes consecutive leading think blocks once and remains stable", () => {
    const once = stripLeadingThinkBlock('<think>第一段</think><think>第二段</think>{"ok":true}');
    expect(once).toBe('{"ok":true}');
    expect(stripLeadingThinkBlock(once)).toBe(once);
  });

  it("returns plain text unchanged", () => {
    expect(stripLeadingThinkBlock("普通正文。")).toBe("普通正文。");
  });
});

describe("createLeadingThinkTagStripper", () => {
  function pushAll(chunks: string[]): { emitted: string[]; flushed: string } {
    const stripper = createLeadingThinkTagStripper();
    const emitted = chunks.map((chunk) => stripper.push(chunk)).filter((piece) => piece.length > 0);
    return { emitted, flushed: stripper.flush() };
  }

  it("suppresses a leading block split across chunk boundaries", () => {
    const { emitted, flushed } = pushAll(["<th", "ink>推理A", "推理B</th", "ink>\n正文", "继续"]);
    expect(emitted.join("")).toBe("正文继续");
    expect(flushed).toBe("");
  });

  it("keeps a closed inline thought separately from the answer", () => {
    const stripper = createLeadingThinkTagStripper();
    expect(stripper.push("<think>私有推理</think>正文")).toBe("正文");
    expect(stripper.reasoning()).toBe("私有推理");
    expect(stripper.flush()).toBe("");
  });

  it("strips consecutive leading think blocks and aggregates their reasoning", () => {
    const stripper = createLeadingThinkTagStripper();
    expect(stripper.push("<think>第一段</think><th")).toBe("");
    expect(stripper.push("ink>第二段</think>正文")).toBe("正文");
    expect(stripper.reasoning()).toBe("第一段第二段");
    expect(stripper.flush()).toBe("");
  });

  it("emits buffered text once the prefix diverges from <think>", () => {
    const { emitted, flushed } = pushAll(["<th", "ree>不是 think 标签", "，正文"]);
    expect(emitted.join("")).toBe("<three>不是 think 标签，正文");
    expect(flushed).toBe("");
  });

  it("passes plain text through immediately", () => {
    const stripper = createLeadingThinkTagStripper();
    expect(stripper.push("正文第一段")).toBe("正文第一段");
    expect(stripper.push("<think>正文中间的字样不受影响")).toBe("<think>正文中间的字样不受影响");
    expect(stripper.flush()).toBe("");
  });

  it("keeps unterminated reasoning separate and returns no body without an answer", () => {
    const stripper = createLeadingThinkTagStripper();
    const emitted = [stripper.push("<think>推理没有闭合")].filter(Boolean);
    const flushed = stripper.flush();
    expect(emitted).toEqual([]);
    expect(flushed).toBe("");
    expect(stripper.reasoning()).toBe("推理没有闭合");
  });

  it("returns the JSON answer after an unterminated thought but excludes the thought", () => {
    const stripper = createLeadingThinkTagStripper();
    expect(stripper.push("<think>推理中提到 {不是答案}\n")).toBe("");
    expect(stripper.push('{"ok":true}')).toBe("");
    expect(stripper.flush()).toBe('{"ok":true}');
    expect(stripper.reasoning()).toBe("推理中提到 {不是答案}\n");
  });

  it("does not truncate a long answer after an unterminated thought", () => {
    const answer = `{"text":"${"正文".repeat(20_000)}"}`;
    const stripper = createLeadingThinkTagStripper();
    stripper.push("<think>已分离的推理\n");
    stripper.push(answer);
    expect(stripper.flush()).toBe(answer);
  });
});

describe("stripThinkBeforeJson", () => {
  it("drops a closed leading think block", () => {
    expect(stripThinkBeforeJson("<think>\nThe user wants {x}\n</think>\n{\"ok\":true}")).toBe("{\"ok\":true}");
  });
  it("skips to the JSON body when the think block is never closed", () => {
    expect(stripThinkBeforeJson("<think>\nThe user wants a summary.\n{\"ok\":true}")).toBe("{\"ok\":true}");
  });
  it("leaves plain JSON alone and drops unterminated thought-only text", () => {
    expect(stripThinkBeforeJson("{\"ok\":true}")).toBe("{\"ok\":true}");
    expect(stripThinkBeforeJson("<think> only thoughts")).toBe("");
  });
});
