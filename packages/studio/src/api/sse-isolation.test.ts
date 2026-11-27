/**
 * SSE 只推给引发事件的那个人。
 *
 * 从前订阅表是 `Set<EventHandler>`，广播时一个 for 循环推给所有连接：
 * 张三写书，李四的浏览器就收到张三的 bookId、章节标题、流水线日志。
 * 114 个广播点，全都这样。这不是性能问题，是越权。
 *
 * 三条底线：
 *   1. 事件只到引发它的人；
 *   2. 拿不到主人的事件**谁也不推** —— 「不知道是谁的就广播给所有人」
 *      正是要修掉的行为，回退到那个默认比少推一条危险得多；
 *   3. 真正与人无关的信号（ping）才走 PUBLIC_EVENTS，而且 payload 里
 *      不许有任何用户数据。
 */
import { describe, it, expect } from "vitest";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const SERVER = new URL("./server.ts", import.meta.url).pathname;
void fileURLToPath;

describe("SSE 事件隔离", () => {
  it("订阅表记名 —— 不再是一个裸的 handler 集合", async () => {
    const text = await readFile(SERVER, "utf-8");
    expect(text).toContain("const subscribers = new Set<Subscriber>()");
    // 老形态：谁连上都收全部
    expect(text).not.toContain("const subscribers = new Set<EventHandler>()");
  });

  it("广播按发起人路由，且拿不到主人时不推", async () => {
    const text = await readFile(SERVER, "utf-8");
    const fn = text.slice(text.indexOf("function broadcast(event: string"));
    const body = fn.slice(0, fn.indexOf("\n}\n"));

    // 取发起人
    expect(body).toContain("currentIdentity().userId");
    // 无归属 → return，而不是继续往下推
    expect(body).toMatch(/if \(!isPublic && !audience\)[\s\S]{0,200}return;/u);
    // 推送交给 deliverLocally（本地广播与跨实例中继共用），那里逐个比对主人
    expect(body).toContain("deliverLocally(event, data, audience)");
    const local = text.slice(text.indexOf("function deliverLocally("));
    const localBody = local.slice(0, local.indexOf("\n}\n"));
    expect(localBody).toContain("sub.userId === audience");
    // 中继来的事件 audience 可能为空：空主人不能匹配上「没登录的连接」
    expect(localBody).toContain("audience !== null && sub.userId === audience");
    // 老形态：无条件全推
    expect(body).not.toMatch(/for \(const handler of subscribers\)/u);
    expect(localBody).not.toMatch(/for \(const handler of subscribers\)/u);
  });

  it("公共事件白名单只有不含用户数据的信号", async () => {
    const text = await readFile(SERVER, "utf-8");
    const decl = text.slice(text.indexOf("const PUBLIC_EVENTS"));
    const list = decl.slice(0, decl.indexOf("]);") + 3);
    // 目前只有 ping。加别的进来必须先确认 payload 里没有书名/章节/日志。
    expect(list).toContain('"ping"');
    for (const leaky of ["book:", "write:", "log", "agent:", "chat:", "creation-loop"]) {
      expect(list, `PUBLIC_EVENTS 里不该有 ${leaky}`).not.toContain(`"${leaky}`);
    }
  });

  it("没有请求身份的后台流程要用 runAsUser 包上主人", async () => {
    const text = await readFile(SERVER, "utf-8");
    // 排程是唯一一处「确实属于某个人、但没有请求」的后台流程。
    // 不包这一层，它的事件就没有归属，会被按第 2 条丢掉。
    expect(text).toContain("void runAsUser(userId, async () =>");
  });
});
