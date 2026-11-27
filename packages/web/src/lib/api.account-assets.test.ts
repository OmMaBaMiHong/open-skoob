import { afterEach, expect, it, vi } from "vitest";
import { fetchAgentTeamDirectory, fetchAgentProfile, fetchBookDirectory, fetchBooks } from "./api";
import { clearAuth, writeAuth } from "./auth-storage";
import { resetApiCacheIdentity } from "./api-cache";
import { routeForMode } from "../types/creation-loop";

afterEach(() => { vi.unstubAllGlobals(); clearAuth(); resetApiCacheIdentity(); });

it("shares only a pending book directory across visible consumers and rereads after completion", async () => {
  let finish!: (response: Response) => void;
  const request = vi.fn(() => new Promise<Response>(resolve => { finish = resolve; }));
  vi.stubGlobal("fetch", request);
  const library = fetchBookDirectory(), sidebar = fetchBooks();
  expect(request).toHaveBeenCalledOnce();
  finish(Response.json({ books: [{ id: "book-one", title: "真实书目" }] }));
  const first = await library, second = await sidebar;
  expect(second).toEqual(first.books); expect(second).not.toBe(first.books);
  request.mockImplementation(async () => Response.json({ books: [] }));
  expect((await fetchBookDirectory()).books).toEqual([]);
  expect(request).toHaveBeenCalledTimes(2);
});

it("does not reuse or display another account's pending book directory", async () => {
  const finish: Array<(response: Response) => void> = [];
  const request = vi.fn(() => new Promise<Response>(resolve => finish.push(resolve)));
  vi.stubGlobal("fetch", request);
  writeAuth({ userId: "alice", token: "alice-test" });
  const alice = fetchBookDirectory();
  const rejected = expect(alice).rejects.toMatchObject({ name: "AbortError" });
  writeAuth({ userId: "bob", token: "bob-test" });
  const bob = fetchBookDirectory();
  expect(request).toHaveBeenCalledTimes(2);
  finish[0](Response.json({ books: [{ id: "private-alice" }] }));
  finish[1](Response.json({ books: [{ id: "private-bob" }] }));
  await rejected; expect((await bob).books).toEqual([{ id: "private-bob" }]);
});

it("rereads merged account directories and cloud profiles while retaining local profile caching", async () => {
  resetApiCacheIdentity();
  let teams: unknown[] = [];
  const request = vi.fn(async (url: string) => Response.json(url.includes("/teams") ? { teams } : { agent: { uid: "same", name: "真实档案" } }));
  vi.stubGlobal("fetch", request);
  expect((await fetchAgentTeamDirectory()).teams).toEqual([]);
  teams = [{ bookId: "cloud:历史书籍", title: "历史书籍", agentCount: 3 }];
  expect((await fetchAgentTeamDirectory()).teams).toHaveLength(1);
  await fetchAgentProfile("cloud:same"); await fetchAgentProfile("cloud:same");
  expect(request).toHaveBeenCalledTimes(4);
  await fetchAgentProfile("local-same"); await fetchAgentProfile("local-same");
  expect(request).toHaveBeenCalledTimes(5);
  expect(decodeURIComponent(routeForMode("conversation", "cloud:历史书籍"))).toBe("/library/cloud:历史书籍");
  expect(routeForMode("conversation", "local-book")).toBe("/conversation/local-book");
});
