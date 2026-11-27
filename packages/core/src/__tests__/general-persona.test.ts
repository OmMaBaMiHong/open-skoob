import { expect, it } from "vitest";
import { inferGeneralPersona, type AgentMessageInput } from "../agent/general/contracts.js";

it.each([
  ["你好", "zhushen"], ["生成一张图片", "tiangong"], ["帮我设计封面", "tiangong"],
  ["上传这本小说，开始拆书", "tianwang"], ["推演主角的选择", "tianyan"], ["打磨一个故事脑洞", "tianmo"],
])("routes %s to %s without changing the user's model", (text, id) => {
  expect(inferGeneralPersona({ parts: [{ type: "text", text }], capabilityRefs: [] })).toBe(id);
});
it("honors an explicit persona before inferring intent, and recognizes a bound source", () => {
  const input = { parts: [{ type: "text", text: "当前进度？" }], capabilityRefs: [{ kind: "source", id: "book" }] } as AgentMessageInput;
  expect(inferGeneralPersona(input)).toBe("tianwang");
  expect(inferGeneralPersona({ ...input, parts: [{ type: "text", text: "给这本书生成封面图片" }] })).toBe("tiangong");
  expect(inferGeneralPersona({ ...input, officialPersonaId: "custom-persona" })).toBe("custom-persona");
});
