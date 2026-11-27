import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GeneralAgentDraft, type GeneralMessageSelection } from "./general-agent-draft";
import { sendHomeAgent } from "./home-agent";

vi.mock("./auth-storage", () => ({ AUTH_CHANGED_EVENT: "auth-changed", readAuth: () => ({ userId: "owner", token: "token" }) }));
const selection: GeneralMessageSelection = { model: { service: "chosen-service", model: "chosen-model" }, selectedSkillAssetIds: [], selectedAgentAssetIds: [], capabilityRefs: [], creationStrategy: "fast" };
const fetcher = vi.fn<typeof fetch>();
beforeEach(() => {
  vi.stubGlobal("window", Object.assign(new EventTarget(), { location: { href: "https://skoob.cc/agent/session" } }));
  vi.stubGlobal("fetch", fetcher); fetcher.mockReset();
});
afterEach(() => vi.unstubAllGlobals());
function fixture(sessionId: string | null = "session") {
  const saved = new Map<string, string>();
  const storage = { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => { saved.set(key, value); }, removeItem: (key: string) => { saved.delete(key); } };
  return { draft: new GeneralAgentDraft(sessionId, storage), restore: () => new GeneralAgentDraft(sessionId, storage) };
}
function receipt() {
  fetcher.mockImplementationOnce(async (_url, init) => {
    const input = JSON.parse(String(init?.body));
    return Response.json({ messageId: input.messageId, runId: "run", status: "queued" });
  });
}

it("freezes project context with the message and keeps it unchanged on an uncertain retry",async () => {
  const { draft } = fixture(); draft.setText("修改这个场次");
  fetcher.mockRejectedValueOnce(new Error("连接中断"));
  await expect(draft.send(selection,undefined,"【剧本工作台上下文】项目 1 / v2")).rejects.toThrow();
  receipt(); await draft.send(selection,undefined,"【剧本工作台上下文】项目 1 / v3");
  const first = JSON.parse(String(fetcher.mock.calls[0]![1]?.body)), retry = JSON.parse(String(fetcher.mock.calls[1]![1]?.body));
  expect(retry).toEqual(first); expect(retry.parts).toEqual([{ type: "text",text: "【剧本工作台上下文】项目 1 / v2" },{ type: "text",text: "修改这个场次" }]);
});

it("preserves unsent text after a selection message is accepted on retry, including after reload", async () => {
  const { draft, restore } = fixture(); draft.setText("还在编辑的创意");
  fetcher.mockRejectedValueOnce(new Error("连接中断"));
  await expect(draft.send(selection, undefined, "【剧本工作台上下文】原作身份", "我选择这部作品", true)).rejects.toThrow();
  const original = draft.getSnapshot().pending;
  const restored = restore(); receipt(); await restored.send(selection);
  expect(JSON.parse(String(fetcher.mock.calls[1]![1]?.body))).toEqual(original);
  expect(restored.getSnapshot()).toMatchObject({ text: "还在编辑的创意", phase: "idle", pending: null });
  receipt(); await restored.send(selection);
  expect(JSON.parse(String(fetcher.mock.calls[2]![1]?.body)).parts).toEqual([{ type: "text", text: "还在编辑的创意" }]);
  expect(restored.getSnapshot().text).toBe("");
});

it.each([[400, "INVALID_INPUT"], [403, "FORBIDDEN"], [404, "NOT_FOUND"], [409, "QUESTION_CLOSED"], [413, "RESOURCE_LIMIT"]])("allows correcting a definitely rejected %s request and persists an editable draft", async (status, code) => {
  const { draft, restore } = fixture();
  draft.setText("保留用户输入"); draft.addReference({ kind: "attachment", id: "original", revision: 2 });
  fetcher.mockResolvedValueOnce(Response.json({ error: { code, message: "请求未接受" } }, { status }));
  await expect(draft.send(selection)).rejects.toThrow("请求未接受");
  const rejectedId = JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body)).messageId;
  expect(draft.getSnapshot()).toMatchObject({ phase: "idle", pending: null, answer: null, text: "保留用户输入", references: [{ kind: "attachment", id: "original", revision: 2 }] });
  const restored = restore();
  restored.setText("修正后的请求"); restored.removeReference(0);
  receipt(); await restored.send(selection);
  const next = JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body));
  expect(next.messageId).not.toBe(rejectedId);
  expect(next.model).toEqual(selection.model);
  expect(next.parts).toEqual([{ type: "text", text: "修正后的请求" }]);
});

it("clears a rejected stale answer target so the draft can become a new message", async () => {
  const { draft } = fixture(); draft.setText("原回答");
  fetcher.mockResolvedValueOnce(Response.json({ error: { code: "QUESTION_CLOSED", message: "问题已关闭" } }, { status: 409 }));
  await expect(draft.send(selection, { runId: "run", questionId: "old-question", revision: 1 })).rejects.toThrow("问题已关闭");
  expect(draft.getSnapshot()).toMatchObject({ phase: "idle", pending: null, answer: null });
  draft.setText("新的问题"); receipt(); await draft.send(selection);
  expect(String(fetcher.mock.calls[1]?.[0])).toContain("/sessions/session/messages");
});

it.each(["network", "server", "timeout", "conflict"])("keeps the same message identity after an uncertain %s result, including reload", async kind => {
  const { draft, restore } = fixture(); draft.setText("不能重复执行");
  if (kind === "network") fetcher.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  else fetcher.mockResolvedValueOnce(Response.json({ error: { code: kind === "conflict" ? "IDEMPOTENCY_CONFLICT" : "UNAVAILABLE", message: "结果未确认" } }, { status: kind === "server" ? 503 : kind === "timeout" ? 408 : 409 }));
  await expect(draft.send(selection)).rejects.toThrow();
  const original = draft.getSnapshot().pending;
  expect(original).not.toBeNull();
  const restored = restore();
  expect(restored.getSnapshot().phase).toBe("uncertain");
  expect(() => restored.setText("替换内容")).toThrow("请先确认");
  receipt(); await restored.send({ ...selection, model: { service: "other", model: "other" } });
  expect(JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body))).toEqual(original);
});

it.each([
  { mode: "guided", strategy: "fast", text: "写一本悬疑小说，先帮我核对相关资料", attachment: false },
  { mode: "conversation", strategy: "simulate", text: "请拆解这本书，分析人物和伏笔", attachment: true },
] as const)("preserves the normal homepage $mode input and its original workflow selection", async ({ mode, strategy, text, attachment }) => {
  const { draft } = fixture(null);
  if (attachment) draft.addReference({ kind: "attachment", id: "original-book", revision: 3 });
  fetcher.mockResolvedValueOnce(Response.json({ sessionId: "home-session" }));
  receipt();
  await expect(sendHomeAgent(draft, {
    text, files: [], summoned: { skills: [], agents: [], caps: [] },
    model: { service: "chosen-service", id: "chosen-model", name: "所选模型", serviceLabel: "所选服务" },
  }, mode, strategy)).resolves.toEqual({ sessionId: "home-session", runId: "run" });
  expect(fetcher.mock.calls.map(([url]) => new URL(String(url), window.location.href).pathname)).toEqual([
    "/api/v1/general-agent/sessions", "/api/v1/general-agent/sessions/home-session/messages",
  ]);
  const input = JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body));
  expect(input).toMatchObject({ sessionId: "home-session", creationMode: mode, creationStrategy: strategy, model: selection.model });
  expect(input.parts).toEqual([{ type: "text", text },
    ...(attachment ? [{ type: "resource", ref: { kind: "attachment", id: "original-book", revision: 3 } }] : []),
  ]);
  expect(input.messageId).toEqual(expect.any(String));
});

it("restores fusion preparation and expert selections together in the same draft", () => {
  const {draft,restore}=fixture();
  draft.setBookContext({sessionKind:"book-create",actionPayload:{intentDraftMode:"mixed",selectingReferences:true}});
  draft.setSelectionPresentation({agents:[],skills:[],caps:[{ref:{kind:"book-team",id:"selected-book"},label:"参考作品"}]});
  expect(restore().getSnapshot()).toMatchObject({bookContext:{actionPayload:{intentDraftMode:"mixed",selectingReferences:true}},selectionPresentation:{caps:[{ref:{kind:"book-team",id:"selected-book"},label:"参考作品"}]}});
});
