// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { AddAgentPage } from "./AddAgentPage";
import { fetchAgentTemplate, fetchAgentTemplates } from "../lib/api";
vi.mock("react-router-dom", () => ({ useNavigate: () => vi.fn(), useSearchParams: () => [new URLSearchParams("id=selected-template")] }));
vi.mock("../i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("../lib/api", async original => ({ ...await original<object>(),
  fetchAgentTemplate: vi.fn(async () => ({ id: "selected-template", name: "保留角色", content: "## 简介\n原有简介\n## 外貌\n原有外貌" })),
  fetchAgentTemplates: vi.fn(),
}));
it("loads the selected template for editing without requesting the directory or losing its fields", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    await act(async () => root.render(<AddAgentPage />));
    expect(fetchAgentTemplate).toHaveBeenCalledExactlyOnceWith("selected-template"); expect(fetchAgentTemplates).not.toHaveBeenCalled();
    expect([...host.querySelectorAll("textarea")].map(field => field.value)).toEqual(expect.arrayContaining(["原有简介", "原有外貌"]));
  } finally { await act(async () => root.unmount()); host.remove(); }
});
