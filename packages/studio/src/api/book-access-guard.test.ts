/**
 * 守卫：书的归属校验必须挂在**中间件**上，不能靠逐条路由。
 *
 * ── 为什么要这条 ──
 *
 * `/books/:id` 这一族有 43 条路由。加中间件之前，其中 **42 条没有任何归属
 * 校验**：列表按人过滤了，但直接按 id 请求一律放行——而 bookId 是书名派生的、
 * 猜得到。别人能读你的全文、导出整本、改你的正文、删掉你的书。
 *
 * 逐条去加靠不住：43 条已经漏了 42 条，以后每加一条都得记得加，而漏掉的那条
 * 不会报错、只会安静地把别人的东西给出去。所以这条测试盯的是**约束本身**：
 * 中间件还在不在，以及它有没有被降级成「只校验路径安全」。
 */
import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { ProjectConfigSchema } from "@skoob/core";
import * as db from "@skoob/core/db";
import { createStudioServer } from "./server.js";

const here = dirname(fileURLToPath(import.meta.url));
const source = await readFile(join(here, "server.ts"), "utf-8");

describe("书的归属校验", () => {
  it("书籍根路径与子路径每次请求都按来访身份查一次权属", async () => {
    const root = await mkdtemp(join(tmpdir(), "skoob-book-access-"));
    const bookId = `guard-${randomUUID()}`;
    const owner = randomUUID(), stranger = randomUUID();
    const role = vi.spyOn(db, "bookRole");
    try {
      await db.saveBook({ id: bookId, title: "归属回归" }, owner);
      const config = ProjectConfigSchema.parse({ name: "book-access", version: "0.1.0",
        llm: { provider: "custom", baseUrl: "https://example.invalid", model: "test" } });
      const app = createStudioServer(config, root, { authRequired: true });
      for (const [suffix, ownerStatus] of [["?view=workbench-assets", 200], ["/chapters", 200], ["/chapters/1", 404]] as const) {
        for (const [user, status] of [[owner, ownerStatus], [stranger, 403]] as const) {
          role.mockClear();
          const response = await app.request(`/api/v1/books/${bookId}${suffix}`, {
            headers: { Authorization: `Bearer test-${user}`, "X-Skoob-User": user },
          });
          expect(response.status).toBe(status);
          expect(role).toHaveBeenCalledExactlyOnceWith(bookId, user);
          if (status === 403) await expect(response.json()).resolves.toMatchObject({ error: { code: "NOT_YOUR_BOOK" } });
        }
      }
    } finally {
      role.mockRestore();
      await db.deleteBook(bookId);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("中间件真的在查归属，不只是校验路径安全", async () => {
    const at = source.indexOf("const assertBookAccess");
    expect(at, "找不到 assertBookAccess").toBeGreaterThan(0);
    const body = source.slice(at, at + 1400);
    // 三件事缺一不可：认人、查这个人在这本书里的角色、拒绝
    expect(body, "没有取请求身份").toContain("identityOf(c)");
    expect(body, "没有查书里的角色").toContain("bookRole(");
    expect(body, "没有拒绝分支").toContain("NOT_YOUR_BOOK");
  });

  it("未知、无主或不属于请求者的书不能绕过归属校验", async () => {
    const at = source.indexOf("const assertBookAccess");
    const body = source.slice(at, at + 1400);
    // 只有发起人直接放行；其余按角色（共创者可写、围观者只读），没有角色就拒绝。
    // 未知 / 无主的书 bookRole 返回 null（core book-store.ts），不会被当成谁的书。
    expect(body).toContain('if (role !== "owner")');
    expect(body).toContain('role === "co_creator"');
  });

  it("共创者不能删书（不可逆操作留给发起人）", async () => {
    const at = source.indexOf("const assertBookAccess");
    const body = source.slice(at, at + 1400);
    expect(body).toContain("deletingBook");
  });

  it("协作者能进：不是只认书主一个人", async () => {
    const at = source.indexOf("const assertBookAccess");
    const body = source.slice(at, at + 1400);
    expect(body).toContain("canSpectateBook(");
  });
});
