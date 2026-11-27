import { afterEach, expect, it, vi } from "vitest";
import { pauseDeconstruction, resumeDeconstruction, replayDeconstructionProfiles, repairDeconstructionChapters, startSourceDeconstruction, extractRealmLadder } from "./api";
import { writeModelChoice, writeThinkingChoice } from "./model-choice";

afterEach(() => { writeModelChoice(null); writeThinkingChoice(null); vi.unstubAllGlobals(); });

it.each([false, true, null])("sends the visible thinking=%s selection for every deconstruction action", async thinking => {
  const request = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ message: "ok", deconstruction: {} }) });
  vi.stubGlobal("fetch", request);
  writeModelChoice({ service: "fixture", serviceLabel: "fixture", id: "fixture", name: "fixture" });
  writeThinkingChoice(thinking);
  await resumeDeconstruction("source");
  await replayDeconstructionProfiles("source");
  await repairDeconstructionChapters("source");
  await startSourceDeconstruction({ sourceId: "source" });
  expect(request.mock.calls.map(call => JSON.parse(call[1].body).thinking)).toEqual(Array(4).fill(thinking !== false));
});

it("rejects a failed pause with the server's real error instead of treating it as accepted", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 409,
    json: async () => ({ error: { code: "DECONSTRUCTION_BUSY", message: "上一轮仍在收尾" } }) }));
  await expect(pauseDeconstruction("same/source")).rejects.toThrow("上一轮仍在收尾");
});

it("returns the acknowledged pause without changing the selected model", async () => {
  const request = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ paused: true, message: "暂停请求已收到" }) });
  vi.stubGlobal("fetch", request);
  await expect(pauseDeconstruction("same/source")).resolves.toEqual({ paused: true, message: "暂停请求已收到" });
  expect(request).toHaveBeenCalledOnce();
  expect(request.mock.calls[0]![0]).toContain("same%2Fsource/pause");
});

it.each(["resume", "profiles", "start", "ladder"])("%s sends the window's new model rather than a task snapshot", async kind => {
  const request = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ message: "ok", deconstruction: {}, ladder: null }) });
  vi.stubGlobal("fetch", request);
  writeModelChoice({ service: "new-provider", serviceLabel: "new", id: "selected-B", name: "B" });
  if (kind === "resume") await resumeDeconstruction("same/source", { remaining: true });
  else if (kind === "profiles") await replayDeconstructionProfiles("same/source");
  else if (kind === "start") await startSourceDeconstruction({ sourceId: "same/source" });
  else await extractRealmLadder("same/source");
  expect(request).toHaveBeenCalledOnce();
  expect(JSON.parse(request.mock.calls[0]![1].body)).toMatchObject({ service: "new-provider", model: "selected-B" });
  expect(request.mock.calls[0]![0]).toContain("same%2Fsource");
});

it("rereads the current database default on each new execution when no window selection exists", async () => {
  writeModelChoice(null);
  let model = "default-B";
  const request = vi.fn(async (url: string) => ({ ok: true, json: async () => url.endsWith("/project/default-model")
    ? { service: "current-provider", defaultModel: model } : { message: "ok" } }));
  vi.stubGlobal("fetch", request);
  await resumeDeconstruction("same-source");
  model = "default-C";
  await resumeDeconstruction("same-source");
  const executions = request.mock.calls.filter(([url]) => url.endsWith("/resume"));
  expect(executions.map(call => JSON.parse((call as unknown as [string, RequestInit])[1].body as string).model)).toEqual(["default-B", "default-C"]);
});

it("does not submit a resume when the user has no current model selection", async () => {
  writeModelChoice(null);
  const request = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ service: null, defaultModel: null }) });
  vi.stubGlobal("fetch", request);
  await expect(resumeDeconstruction("same-source")).rejects.toThrow(/默认服务和模型/);
  expect(request).toHaveBeenCalledOnce();
  expect(request.mock.calls[0]![0]).toContain("/project/default-model");
});
