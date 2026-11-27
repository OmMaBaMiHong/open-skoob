import { expect, it, vi } from "vitest";
import type { WebResearchPort } from "@skoob/core";
import { chapterMatch, excerptMatch, verifyPredefinedBook } from "./predefined-book-verification.js";

const text = Array.from({ length: 80 }, (_, n) => `村庄第${n}个夜晚，小火人抱着书走过长街，守卫在城门旁等待消息，远处钟声渐渐消失。`).join("\n");
const first = { title: "第一章 起火", content: `第一章 起火\n${text}`, number: 1 };
const upload = { chapterCount: 100, chapters: [first, { ...first, number: 50 }, { ...first, number: 90 }] };
const book = { title: "焚诀测试书", author: "测试作者" };
function research(intro: string, chapter: string, host = "www.qidian.com"): WebResearchPort {
  return {
    search: vi.fn(async () => ({ sources: [{ url: `https://${host}/book/1/`, title: book.title, snippet: "" }], receipt: { provider: "public", requests: 1 } })),
    read: vi.fn(async url => ({ content: url.endsWith("/book/1/") ? `${book.title} ${book.author}\n简介：${intro}\n[第一章 起火](https://${host}/chapter/1/2/)` : `${book.title} ${book.author}\n第一章 起火\n${chapter}`, requests: 1 })),
  };
}

it("reads publisher metadata and the linked first chapter, compares distributed body samples, and records evidence", async () => {
  const web = research(`${"小火人寻找真相的故事。".repeat(20)}\n共100章`, text);
  expect(await verifyPredefinedBook(book, upload, web)).toMatchObject({ introduction: { chapterCount: 100 }, unverified: [], chapters: expect.arrayContaining([expect.objectContaining({ number: 1, match: 1 })]) });
  expect(web.read).toHaveBeenCalledTimes(6);
});

it("搜不到、对不上、搜索报错都不拦用户：记入 unverified 放行（2026-10-18 用户裁决）", async () => {
  expect(chapterMatch(first.content, "村庄第0个夜晚")).toBeLessThan(0.9);
  // 页面读到了但正文对不上：取证失败，放行。
  await expect(verifyPredefinedBook(book, upload, research(`${"简介内容".repeat(40)}\n共100章`, "随意编造".repeat(400))))
    .resolves.toMatchObject({ unverified: [1, 50, 90] });
  // 页面没有目录章数：无正面证据，放行。
  await expect(verifyPredefinedBook(book, upload, research("简介内容".repeat(40), text)))
    .resolves.toBeTruthy();
  // 非可信站点的搜索结果一个都不读，全部放行。
  const unknown = research(`${"简介内容".repeat(40)}\n共100章`, text, "qidian.com.attacker.invalid");
  await expect(verifyPredefinedBook(book, upload, unknown)).resolves.toMatchObject({ unverified: [1, 50, 90] });
  expect(unknown.read).not.toHaveBeenCalled();
  // 搜索直接抛错（搜索源不可用）：同样放行。
  const failed = research("", text); vi.mocked(failed.search).mockRejectedValue(new Error("offline"));
  await expect(verifyPredefinedBook(book, upload, failed)).resolves.toMatchObject({ unverified: [1, 50, 90] });
});

it("在线查到的目录章数相差超过两成才拦：两成以内放行", async () => {
  // 在线 120 章、上传 100 章：相差 20 ≤ ceil(120×20%)=24，放行。
  await expect(verifyPredefinedBook(book, upload, research(`${"简介内容".repeat(40)}\n共120章`, text)))
    .resolves.toMatchObject({ introduction: { chapterCount: 120 } });
  // 在线 100 章、上传 79 章：相差 21 > 20，拦。
  await expect(verifyPredefinedBook(book, { ...upload, chapterCount: 79 }, research(`${"简介内容".repeat(40)}\n共100章`, text)))
    .rejects.toThrow("相差超过两成");
  // 相差正好 20（上传 80）：放行。
  await expect(verifyPredefinedBook(book, { ...upload, chapterCount: 80 }, research(`${"简介内容".repeat(40)}\n共100章`, text)))
    .resolves.toBeTruthy();
  expect(excerptMatch(first.content, text.slice(0, 900))).toBe(true);
  expect(excerptMatch(first.content, text.slice(0, 50))).toBe(false);
});

it("tolerates Chinese versus Arabic chapter numbering; redirected evidence counts as unverified and passes", async () => {
  const web = research(`${"简介内容".repeat(40)}\n共100章`, text);
  const read = web.read;
  web.read = async (...args) => { const page = await read(...args); return { ...page, content: page.content.replaceAll("第一章", "第1章") }; };
  expect(await verifyPredefinedBook(book, upload, web)).toMatchObject({ chapters: expect.any(Array) });
  web.read = async (...args) => ({ ...(await read(...args)), content: `URL: https://attacker.invalid/book\n${(await read(...args)).content}` });
  await expect(verifyPredefinedBook(book, upload, web)).resolves.toMatchObject({ unverified: [1, 50, 90] });
});
