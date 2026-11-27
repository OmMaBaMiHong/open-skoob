import { describe, expect, it } from "vitest";
import { humanizeLoopError, loopErrorReason } from "./loop-error";

describe("创作编排失败消息", () => {
  it("历史里的 JSON 原文 → 一句人话", () => {
    const content = '❌ 创作编排失败：[\n {\n  "code": "custom",\n  "message": "本卷各小循环章数合计必须覆盖本卷预算",\n  "path": []\n }\n]\n\n当前任务已中断。点击下方「重试」重新执行中断的步骤。';
    expect(loopErrorReason(content)).toBe("本卷各小循环章数合计必须覆盖本卷预算");
  });
  it("不是编排失败消息 → null；普通错误原样", () => {
    expect(loopErrorReason("你好")).toBeNull();
    expect(humanizeLoopError("模型超时")).toBe("模型超时");
  });
});
