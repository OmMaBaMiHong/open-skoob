import { act, StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { DATA_SOURCE_NAVIGATION_EVENT, HOME_NAVIGATION_EVENT, readOAuthDraft, useOAuthDraft } from "./use-oauth-draft";
const identity = vi.hoisted(() => ({ userId: "owner-a" }));
vi.mock("../lib/auth-storage", () => ({ readAuth: () => ({ userId: identity.userId }) }));
vi.mock("../lib/account", () => ({ OAUTH_START_EVENT: "skoob:oauth-start" }));
const onError = () => {};

it("keeps website-return input, attachments and context in owner-scoped memory and consumes it under StrictMode", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const draft = { input: "未发送的章节想法", files: [{ filename: "母本.txt" }], mode: "short", search: "mode=short&tianmo=book" };
  function Capture() { useOAuthDraft("create", draft, onError); return null; }
  function Restore() { const [value] = useState(() => readOAuthDraft("create"));useOAuthDraft("create", value ?? {}, onError);return <output>{JSON.stringify(value)}</output>; }
  const host = document.createElement("div");const root = createRoot(host);
  try {
    await act(async () => root.render(<Capture />));
    window.dispatchEvent(new Event(HOME_NAVIGATION_EVENT));
    await act(async () => root.render(null));
    expect(readOAuthDraft("create")).toEqual(draft);
    identity.userId = "owner-b";expect(readOAuthDraft("create")).toBeNull();
    identity.userId = "owner-a";
    await act(async () => root.render(<StrictMode><Restore /></StrictMode>));
    expect(host.textContent).toContain("未发送的章节想法");expect(host.textContent).toContain("母本.txt");
    expect(readOAuthDraft("create")).toBeNull();
  } finally { await act(async () => root.unmount()); }
});


it("restores a signed-in data-source draft after navigation without exposing it to another account", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  identity.userId = "owner-a";
  const draft = { input: "切回后继续写", files: [{ filename: "小说.txt", text: "正文" }], strategy: "simulate" };
  function Capture() { useOAuthDraft("source-test", draft, onError); return null; }
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(<Capture />));
    expect(window.dispatchEvent(new Event(DATA_SOURCE_NAVIGATION_EVENT, { cancelable: true }))).toBe(true);
    await act(async () => root.unmount());
    identity.userId = "owner-b"; expect(readOAuthDraft("source-test")).toBeNull();
    identity.userId = "owner-a"; expect(readOAuthDraft("source-test")).toEqual(draft);
  } finally { sessionStorage.clear(); identity.userId = "owner-a"; }
});

it("retains a creation draft across a refresh on the production page, scoped to the original owner", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  identity.userId = "owner-a";
  const draft = { input: "制作页刷新后回小说继续写", mode: "long", model: { service: "relay", id: "chosen-model" } };
  function Capture() { useOAuthDraft("production-return", draft, onError); return null; }
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(<Capture />));
    window.dispatchEvent(new Event(HOME_NAVIGATION_EVENT));
    await act(async () => root.unmount());
    // A module reload drops the SPA-only snapshot, as a browser refresh does.
    vi.resetModules();
    const refreshed = await import("./use-oauth-draft");
    identity.userId = "owner-b"; expect(refreshed.readOAuthDraft("production-return")).toBeNull();
    identity.userId = "owner-a"; expect(refreshed.readOAuthDraft("production-return")).toEqual(draft);
  } finally { sessionStorage.clear(); identity.userId = "owner-a"; }
});
