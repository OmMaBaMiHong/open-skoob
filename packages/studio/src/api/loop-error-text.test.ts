import { describe, expect, it } from "vitest";
import { humanizeLoopError } from "./loop-error-text.js";

describe("创作编排错误转人话", () => {
  it("zod 校验数组 → 只留中文说明，去重", () => {
    const raw = '[\n {\n  "code": "custom",\n  "message": "本卷各小循环章数合计必须覆盖本卷预算",\n  "path": []\n },{"code":"custom","message":"本卷各小循环章数合计必须覆盖本卷预算","path":[]}\n]';
    expect(humanizeLoopError(raw)).toBe("本卷各小循环章数合计必须覆盖本卷预算");
  });
  it("带前缀的保留前缀", () => {
    expect(humanizeLoopError('章纲校验失败: [{"message":"缺少主线"}]')).toBe("章纲校验失败：缺少主线");
  });
  it("普通错误原样", () => {
    expect(humanizeLoopError("  模型超时  ")).toBe("模型超时");
    expect(humanizeLoopError("数组 [不是 JSON")).toBe("数组 [不是 JSON");
  });
});
