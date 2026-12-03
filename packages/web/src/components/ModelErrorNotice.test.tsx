// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ModelErrorNotice } from "./ModelErrorNotice";
import { WorkflowError } from "./WorkflowError";

it("shares the same billing message and alert style across settings and workflow", () => {
  const error = "当前 Key 所属订阅套餐的月额度已用完。";
  for (const element of [<ModelErrorNotice error={error} title="连接失败" />, <ModelErrorNotice error={error} />, <WorkflowError error={error} title="章节正文失败"><button>重新生成</button></WorkflowError>]) {
    const host = document.createElement("div"); host.innerHTML = renderToStaticMarkup(element);
    expect(host.querySelector('[role="alert"]')?.className).toBe("st-result is-fail");
    expect(host.querySelector(".st-result-meta")?.textContent).toBe(error);
    expect(host.querySelector("details")).toBeNull();
  }
});
it("uses the structured balance reason and does not replace it with a model-unavailable hint", () => {
  const html = renderToStaticMarkup(<ModelErrorNotice error={Object.assign(new Error("insufficient balance"), { code: "INSUFFICIENT_BALANCE" })} />);
  expect(html).toContain("insufficient balance");
  expect(html).not.toContain("模型不可用");
});
