import { describe, expect, it } from "vitest";
import { ActionPayloadSchema } from "../interaction/action-envelope.js";

describe("分步审阅动作契约", () => {
  it.each(["confirm", "reject", "retry"])("接受 %s，拒绝与重试生成是独立动作", (decision) => {
    const payload = { loop: { loopId: "loop", stepId: "worldview", decision, feedback: "补充证据规则" } };
    expect(ActionPayloadSchema.parse(payload)).toEqual(payload);
  });
});
