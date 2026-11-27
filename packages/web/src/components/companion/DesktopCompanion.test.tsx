import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { writeAuth } from "../../lib/auth-storage";
import { UiShellContext } from "../../lib/ui-shell";
import { CompanionPreferences } from "./CompanionPreferences";
import { DesktopCompanion } from "./DesktopCompanion";
import { saveDesktopCompanionPreferences } from "./companion-preferences";

const { bots } = vi.hoisted(() => ({ bots: [
  { id: "active", name: "已启用角色", enabled: true },
  { id: "inactive", name: "休眠角色", enabled: false },
] }));
vi.mock("../../hooks/use-personal-bots", () => ({ usePersonalBots: (enabled: boolean) => ({ view: enabled ? { bots } : null }) }));
vi.mock("../../lib/api", async original => ({ ...await original<object>(), fetchJson: vi.fn(async () => ({ settings: null, agentUid: null, appearance: "" })) }));

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  localStorage.clear();
  writeAuth({ token: "test-token", userId: "1" });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

function ActiveRoute() {
  const { pathname, state } = useLocation();
  return <output>{pathname}{state?.selectedBot ? ` ${state.selectedBot.id} ${state.selectedBot.ownerId}` : ""}</output>;
}

const render = () => act(async () => root.render(<MemoryRouter><UiShellContext.Provider value="web">
  <CompanionPreferences bot={bots[0]} /><DesktopCompanion /><ActiveRoute />
</UiShellContext.Provider></MemoryRouter>));

it("offers the named appearances and associates them only with enabled Bots", async () => {
  await render();
  await act(async () => [...host.querySelectorAll<HTMLButtonElement>("#desktop-companion button")].find(button => button.textContent === "桌宠皮肤")?.click());
  expect([...document.querySelectorAll('[aria-label="桌宠预设"] button')].map(button => button.textContent)).toEqual([
    "蓝色大肥鱼", "肌肉梁文锋", "奥特曼", "Claude 娘",
  ]);
  expect(host.querySelector<HTMLButtonElement>("#desktop-companion footer button")?.disabled).toBe(true);
  expect(host.querySelector(".desktop-companion")).toBeNull();
});

it("restores the selected artwork only for the current account and hides it without updating the Bot", async () => {
  const appearance = { image: "data:image/png;base64,sample", still: "data:image/webp;base64,still" };
  saveDesktopCompanionPreferences("1", {
    subjectId: "active", skin: "sam", visible: true, artworks: { sam: appearance },
    profiles: { active: { skin: "sam", line: "今天聊分镜。", artworks: { sam: appearance } } },
  });
  await render();
  const companion = host.querySelector('.desktop-companion[aria-label="已启用角色桌宠"]');
  expect(companion?.querySelector('img[alt="奥特曼"]')?.getAttribute("src")).toBe(appearance.image);
  expect(companion?.querySelector(".companion-line")?.textContent).toBe("今天聊分镜。");
  expect(companion?.querySelector('source[media="(prefers-reduced-motion: reduce)"]')?.getAttribute("srcset")).toBe(appearance.still);
  await act(async () => companion?.querySelector<HTMLAnchorElement>('a[aria-label="与已启用角色聊天"]')?.click());
  expect(host.querySelector("output")?.textContent).toBe("/agent active 1");
  await act(async () => writeAuth({ token: "another-test-token", userId: "2" }));
  expect(host.querySelector(".desktop-companion")).toBeNull();
  await act(async () => writeAuth({ token: "test-token", userId: "1" }));
  await act(async () => host.querySelector<HTMLButtonElement>('.desktop-companion button')?.click());
  expect(host.querySelector(".desktop-companion")).toBeNull();
  expect(bots[0]?.enabled).toBe(true);
});
