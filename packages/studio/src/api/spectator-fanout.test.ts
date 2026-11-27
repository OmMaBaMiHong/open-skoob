/**
 * 围观的扇出规则 —— 这是**对「只推给引发者」那条隔离规则的一处放宽**，
 * 所以必须证明它只放宽了该放宽的那点。
 *
 * 这里测的是 server.ts 里 broadcast 的路由判断，抽成同形状的纯函数来跑：
 * 真正的 broadcast 缠着 SSE stream 和 AsyncLocalStorage，为了测它去起一个
 * 服务器，测的就不是这条规则本身了。两边的判断条件必须保持一致——
 * 改 broadcast 时请一并改这里。
 */
import { describe, expect, it } from "vitest";

const SPECTATABLE_EVENTS: ReadonlySet<string> = new Set([
  "theater:message", "theater:speaking", "theater:delta", "theater:speaking-end", "chat:round",
]);
const PUBLIC_EVENTS: ReadonlySet<string> = new Set(["ping"]);

interface Sub { readonly userId: string | null; readonly watching: string | null }

/** 与 server.ts broadcast 里那段路由判断同构。 */
function receivers(
  subs: ReadonlyArray<Sub>,
  event: string,
  data: { bookId?: string } | null,
  audience: string | null,
): ReadonlyArray<Sub> {
  const isPublic = PUBLIC_EVENTS.has(event);
  const raw = SPECTATABLE_EVENTS.has(event) ? data?.bookId : undefined;
  const spectatable = typeof raw === "string" && raw.length > 0 ? raw : null;
  if (!isPublic && !audience) return [];
  return subs.filter((sub) =>
    isPublic || sub.userId === audience || (spectatable !== null && sub.watching === spectatable));
}

const owner: Sub = { userId: "u1", watching: "书A" };
const guest: Sub = { userId: "u2", watching: "书A" };
const elsewhere: Sub = { userId: "u3", watching: "书B" };
const idle: Sub = { userId: "u4", watching: null };
const anon: Sub = { userId: null, watching: null };
const all = [owner, guest, elsewhere, idle, anon];

describe("剧场事件的围观扇出", () => {
  it("同一本书的围观者都收得到", () => {
    const got = receivers(all, "theater:delta", { bookId: "书A" }, "u1");
    expect(got).toEqual([owner, guest]);
  });

  it("看别的书的人收不到", () => {
    const got = receivers(all, "theater:message", { bookId: "书A" }, "u1");
    expect(got).not.toContain(elsewhere);
  });

  it("没在围观的人，收不到别人在书里演的戏", () => {
    // u4 没声明围观任何书：书A 里发生的事跟他无关。
    expect(receivers(all, "theater:message", { bookId: "书A" }, "u1")).not.toContain(idle);
    // 但他自己触发的事件照收（同时也会推给正在看那本书的人——围观就是这个意思）。
    expect(receivers(all, "theater:message", { bookId: "书A" }, "u4")).toContain(idle);
  });

  it("匿名连接收不到任何剧场事件", () => {
    const got = receivers(all, "theater:delta", { bookId: "书A" }, "u1");
    expect(got).not.toContain(anon);
  });

  /* ── 下面几条是这次放宽的边界，漏一条就是把别人的东西推出去 ── */

  it("不在名单里的事件不扇出——哪怕带着 bookId", () => {
    // log / write:* 的 payload 里有提示词、报错、章节内容，围观者不该看到。
    for (const event of ["log", "write:complete", "llm:progress", "creation-loop:error"]) {
      expect(receivers(all, event, { bookId: "书A" }, "u1")).toEqual([owner]);
    }
  });

  it("剧场事件没带 bookId 时退回只推给引发者", () => {
    expect(receivers(all, "theater:delta", {}, "u1")).toEqual([owner]);
    expect(receivers(all, "theater:delta", null, "u1")).toEqual([owner]);
  });

  it("拿不到引发者时谁也不推（ping 除外）", () => {
    expect(receivers(all, "theater:delta", { bookId: "书A" }, null)).toEqual([]);
    expect(receivers(all, "ping", null, null)).toEqual(all);
  });

  it("bookId 是空串不当作一本书", () => {
    // 空串如果被当成书 id，watching 也是空串的订阅者就会互相收到对方的事件。
    const subs = [{ userId: "u1", watching: "" }, { userId: "u9", watching: "" }];
    expect(receivers(subs, "theater:delta", { bookId: "" }, "u1")).toEqual([subs[0]]);
  });
});
