import { expect, it } from "vitest";
import { reduceExecutionLog } from "./execution-log";

it("describes streamed model output as output rather than source text read", () => {
  const at = "2026-10-21T00:00:00Z";
  const rows = reduceExecutionLog([], { type: "deconstruction:llm", data: { totalChars: 4921, at } }, {});
  expect(rows[0]).toMatchObject({ label: "模型输出", detail: "已输出 4,921 字符", at: Date.parse(at) });
});
