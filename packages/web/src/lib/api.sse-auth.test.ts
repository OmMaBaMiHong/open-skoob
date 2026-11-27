import { afterEach, expect, it, vi } from "vitest";
import { clearAuth, writeAuth } from "./auth-storage";
import { AgentEventSource } from "./api";

const connection = vi.hoisted(() => ({
  url: "",
  listeners: [] as string[],
  fetch: null as null | ((input: RequestInfo | URL, init: RequestInit) => Promise<Response>),
}));

vi.mock("eventsource", () => ({
  EventSource: class {
    constructor(url: string, options: { fetch: typeof connection.fetch }) {
      connection.url = url;
      connection.fetch = options.fetch;
    }
    addEventListener(type: string) { connection.listeners.push(type); }
    close() {}
  },
}));

afterEach(() => { clearAuth(); vi.unstubAllGlobals(); });

it("keeps the long lived bearer out of the SSE URL and sends it in headers", async () => {
  writeAuth({ token: "long-lived-token", userId: "111" });
  const fetch = vi.fn().mockResolvedValue(new Response("", { status: 200 }));
  vi.stubGlobal("fetch", fetch);
  const stream = new AgentEventSource(() => {});
  stream.connect();
  expect(connection.url).toContain("/events");
  expect(connection.url).not.toContain("long-lived-token");
  expect(connection.url).not.toContain("access_token");
  await connection.fetch!(connection.url, { headers: { Accept: "text/event-stream" } });
  expect(fetch).toHaveBeenCalledWith(connection.url, expect.objectContaining({
    headers: { Accept: "text/event-stream", Authorization: "Bearer long-lived-token", "X-Skoob-User": "111" },
  }));
  stream.disconnect();
});


it("asks the existing SSE endpoint for the session task snapshot and listens for it", () => {
  connection.listeners = [];
  const stream = new AgentEventSource(() => {}, undefined, { sessionId: "six-master-session", watchBookId: "book" });
  stream.connect();
  expect(connection.url).toContain("sessionId=six-master-session");
  expect(connection.url).toContain("book=book");
  expect(connection.listeners).toContain("task:snapshot");
  stream.disconnect();
});
