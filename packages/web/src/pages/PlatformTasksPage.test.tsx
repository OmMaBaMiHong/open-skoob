import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { RewardAnnouncement } from "../components/RewardAnnouncement";
import { PlatformTasksPage } from "./PlatformTasksPage";

const api = vi.hoisted(() => ({ get: vi.fn(), books: vi.fn() }));
vi.mock("../lib/api", async original => ({ ...await original<object>(), fetchJson: api.get, fetchTianwangCatalog: api.books }));

it("links the announcement to four posters and keeps real catalog tasks visible during a ledger outage", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  api.get.mockResolvedValue({ campaigns: [
    { kind: "publication", status: "preparing", amountsYuan: [1] },
    { kind: "book", status: "unavailable", amountsYuan: [5] },
  ] });
  api.books.mockResolvedValue({ authors: [{ books: [
    { assetId: "1", title: "公开悬赏书", bountyYuan: 5 }, { assetId: "2", title: "普通模板" },
  ] }] });
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<MemoryRouter initialEntries={["/"]} future={{ v7_startTransition: true, v7_relativeSplatPath: true }}><Routes>
      <Route path="/" element={<RewardAnnouncement />} /><Route path="/tasks" element={<PlatformTasksPage />} />
    </Routes></MemoryRouter>));
    expect(host.textContent).toContain("指定书首完奖励 ¥5");
    expect(host.textContent).not.toContain("完结作品公开可获");
    await act(async () => host.querySelector<HTMLAnchorElement>(".reward-announcement a")!.click());
    expect(host.querySelectorAll(".reward-poster img")).toHaveLength(4);
    expect(api.books).not.toHaveBeenCalled();
    await act(async () => host.querySelector<HTMLAnchorElement>('[data-activity="book"] a')!.click());
    expect(host.querySelector(".reward-offer-list")?.textContent).toBe("公开悬赏书¥5");
    expect(host.textContent).toContain("参与资格以平台台账核对为准");
  } finally { await act(async () => root.unmount()); host.remove(); }
});
