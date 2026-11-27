// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { fetchJson } from "../lib/api";
import { useComposerTemplates } from "./use-composer-templates";

vi.mock("../lib/api", () => ({ fetchJson: vi.fn() }));
vi.mock("../lib/auth-storage", () => ({ readAuth: () => ({ userId: "owner" }) }));

it("requests only supported role and setting metadata on opening, merges scopes, and excludes unpublished versions", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.mocked(fetchJson).mockImplementation(async path => {
    const query = new URL(path, "http://localhost").searchParams;
    const type = query.get("type");
    if (type !== "agent" && type !== "setting") throw new Error("INVALID_TYPE");
    expect(query.get("summary")).toBe("1");
    return { items: [
      { assetId: type, type, name: type, currentVersion: 2 },
      { assetId: "draft", type, currentVersion: null },
    ] } as never;
  });
  const host = document.createElement("div"); const root = createRoot(host);
  let result: ReturnType<typeof useComposerTemplates>;
  function View({ enabled }: { enabled: boolean }) { result = useComposerTemplates(enabled); return null; }
  try {
    await act(async () => root.render(<View enabled={false} />));
    expect(fetchJson).not.toHaveBeenCalled();
    await act(async () => root.render(<View enabled />));
    expect(fetchJson).toHaveBeenCalledTimes(4);
    expect(new Set(vi.mocked(fetchJson).mock.calls.map(([path]) => new URL(path, "http://localhost").searchParams.get("scope")))).toEqual(new Set(["public", "mine"]));
    expect(result!.error).toBeNull();
    expect(result!.items.map(item => item.assetId)).toEqual(["agent", "setting"]);
  } finally { await act(async () => root.unmount()); }
});
