import { expect, it } from "vitest";
import { userFacingError } from "./worker.js";

// 线上 9-24：用户看到的只有「模型执行未完成，请重试」，真实原因是上游 403。
it("shows the upstream error as-is instead of a generic retry message", () => {
  const raw = '403: {"message":"该 Key (product_type=copilot) 不支持模型 [G]eepseek-v4-flash","type":"permission_error","param":"","code":403}';
  expect(userFacingError(raw)).toBe(raw);
  expect(userFacingError(new Error(raw))).toBe(raw);
});

it("hides credentials echoed in the error but keeps everything else", () => {
  const shown = userFacingError('401 invalid: Authorization: Bearer sk-abcdef1234567890 api_key=xyz987654321 at https://relay.test/v1');
  expect(shown).not.toContain("abcdef1234567890");
  expect(shown).not.toContain("xyz987654321");
  expect(shown).toContain("401 invalid");
  expect(shown).toContain("https://relay.test/v1");
});

it("truncates very long errors and never returns an empty message", () => {
  expect(userFacingError("x".repeat(2000)).length).toBeLessThanOrEqual(801);
  expect(userFacingError("")).toBe("执行未完成，请查看任务状态并重试");
});
