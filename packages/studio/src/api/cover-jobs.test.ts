import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { __setS3ForTest, readBook, requirePool, saveBook } from "@skoob/core/db";
import { createCoverJob, readCoverJob, publicCoverJob, applyBookCover, listCoverJobs } from "./cover-jobs.js";
import { defaultCoverConfig } from "./cover-strategies.js";
import type { generateConfiguredCover } from "./cover-generation.js";

const bytes = new Uint8Array([1, 2, 3]);
let owner: string;
let objects: Map<string, Uint8Array>;
const generators: Array<() => void> = [];
beforeEach(() => {
  owner = `cover-test-${crypto.randomUUID()}`;
  objects = new Map();
  __setS3ForTest({ send: async (command: { input: { Key: string; Body?: Uint8Array } }) => {
    const { Key, Body } = command.input;
    if (Body) { objects.set(Key, Body); return {}; }
    const data = objects.get(Key); if (!data) throw new Error("missing object");
    return { Body: { transformToByteArray: async () => data }, ContentType: "image/png" };
  } } as never);
});
afterEach(async () => {
  generators.splice(0).forEach(release => release());
  await requirePool().query("DELETE FROM studio_agent_jobs WHERE user_id=$1", [owner]);
  await requirePool().query("DELETE FROM book WHERE owner_user_id=$1", [owner]);
  __setS3ForTest(null);
});
function generator(wait?: Promise<void>): typeof generateConfiguredCover {
  return vi.fn(async (_root, input, options) => {
    await options.onStage?.("planning");
    await wait;
    await options.onStage?.("generating");
    await options.onStage?.("composing");
    return { poster: Buffer.from(bytes), raw: { buffer: Buffer.from(bytes), extension: "png" as const, contentType: "image/png" },
      brief: { title: input.title }, prompt: "ink", style: options.config.styles[0]!, reason: "matched", textModel: "text-model", imageModel: "image-model" };
  });
}
it("returns durable candidates, deduplicates paid submissions and isolates receipts", async () => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; }); generators.push(release);
  const generate = generator(held), config = defaultCoverConfig(owner);
  const request = { root: "/unused", ownerId: owner, input: { title: "星门", genre: "科幻" }, config, key: "same-request", generate };
  const first = await createCoverJob(request);
  const second = await createCoverJob(request);
  expect(second.id).toBe(first.id);
  await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(1));
  expect((await readCoverJob(owner, first.id, "user"))?.status).toBe("planning");
  expect(await readCoverJob("another-owner", first.id, "user")).toBeNull();
  expect(await readCoverJob(owner, first.id, "platform")).toBeNull();
  release();
  await vi.waitFor(async () => expect((await readCoverJob(owner, first.id, "user"))?.status).toBe("completed"));
  const result = (await readCoverJob(owner, first.id, "user"))!;
  expect(result).toMatchObject({ imageModel: "image-model", textModel: "text-model" });
  expect(objects.has(result.imageKey!)).toBe(true);
  const publicResult = await publicCoverJob(result);
  expect(publicResult).not.toHaveProperty("rawKey");
  expect(publicResult).not.toHaveProperty("brief");
});
it("does not apply a candidate implicitly and retains legacy cover bytes when applied", async () => {
  const bookId = `cover-book-${crypto.randomUUID()}`;
  await saveBook({ id: bookId, title: "真正的书名", genre: "历史" }, owner);
  objects.set("legacy.png", bytes);
  await requirePool().query("UPDATE book SET cover_key='legacy.png' WHERE slug=$1", [bookId]);
  const first = await createCoverJob({ root: "/unused", ownerId: owner, input: { title: "真正的书名", genre: "历史", bookId }, config: defaultCoverConfig(owner), key: "apply", generate: generator() });
  await vi.waitFor(async () => expect((await readCoverJob(owner, first.id, "user"))?.status).toBe("completed"));
  const job = (await readCoverJob(owner, first.id, "user"))!;
  expect((await readBook(bookId))?.coverKey).toBe("legacy.png");
  await expect(applyBookCover("another-owner", bookId, job)).rejects.toThrow("无权");
  await applyBookCover(owner, bookId, job);
  expect((await readBook(bookId))?.coverKey).toBe(job.imageKey);
  const history = await listCoverJobs(owner, "user", bookId);
  const recovered = history.find(item => item.styleName === "原有封面")!;
  expect(recovered.imageKey).toMatch(/^covers\/revisions\//);
  expect(objects.get(recovered.imageKey!)).toEqual(bytes);
  await applyBookCover(owner, bookId, recovered);
  expect((await readBook(bookId))?.coverKey).toBe(recovered.imageKey);
});
it("keeps an interrupted provider call uncertain and never repeats the paid generation", async () => {
  const generate = vi.fn(async (_root, _input, options) => { await options.onStage?.("generating"); throw new Error("网络连接中断"); }) as typeof generateConfiguredCover;
  const request = { root: "/unused", ownerId: owner, input: { title: "雨夜", genre: "悬疑" }, config: defaultCoverConfig(owner), key: "failed", generate };
  const first = await createCoverJob(request);
  await vi.waitFor(async () => expect((await readCoverJob(owner, first.id, "user"))?.status).toBe("uncertain"));
  expect((await createCoverJob(request)).id).toBe(first.id);
  expect(generate).toHaveBeenCalledTimes(1);
});
it("reports expired running receipts as uncertain after process loss", async () => {
  const id = `cover-${crypto.randomUUID()}`;
  const job = { id, status: "generating", input: { title: "星门", genre: "科幻" }, configVersion: 1, createdAt: new Date().toISOString() };
  await requirePool().query(`INSERT INTO studio_agent_jobs(slug,user_id,request_key,status,response,expires_at)
    VALUES($1,$2,$1,'running',$3,now()-interval '1 minute')`, [id, owner, JSON.stringify({ kind: "cover", scope: "user", job })]);
  expect(await readCoverJob(owner, id, "user")).toMatchObject({ status: "uncertain", error: expect.stringContaining("未自动") });
});

it("retains the decoded raw image if composition fails without another provider request", async () => {
  const generate = vi.fn(async (_root, _input, options) => {
    await options.onStage?.("generating");
    await options.onRaw?.({ buffer: Buffer.from(bytes), extension: "png", contentType: "image/png" }, {
      style: options.config.styles[0]!, reason: "matched", textModel: "text-model", imageModel: "image-model", brief: {}, prompt: "ink",
    });
    await options.onStage?.("composing");
    throw new Error("排版失败");
  }) as typeof generateConfiguredCover;
  const request = { root: "/unused", ownerId: owner, input: { title: "雨夜", genre: "悬疑" }, config: defaultCoverConfig(owner), key: "raw-recovery", generate };
  const first = await createCoverJob(request);
  await vi.waitFor(async () => expect((await readCoverJob(owner, first.id, "user"))?.status).toBe("failed"));
  const failed = (await readCoverJob(owner, first.id, "user"))!;
  expect(new Uint8Array(objects.get(failed.rawKey!)!)).toEqual(bytes);
  expect(failed.imageKey).toBeUndefined();
  expect((await createCoverJob(request)).id).toBe(first.id);
  expect(generate).toHaveBeenCalledTimes(1);
});
it("keeps the persisted candidate completed when the redundant metadata copy fails", async () => {
  __setS3ForTest({ send: async (command: { input: { Key: string; Body?: Uint8Array } }) => {
    if (command.input.Key.endsWith("metadata.json")) throw new Error("metadata unavailable");
    if (command.input.Body) objects.set(command.input.Key, command.input.Body);
    return {};
  } } as never);
  const first = await createCoverJob({ root: "/unused", ownerId: owner, input: { title: "星门", genre: "科幻" }, config: defaultCoverConfig(owner), key: "metadata", generate: generator() });
  await vi.waitFor(async () => expect((await readCoverJob(owner, first.id, "user"))?.status).toBe("completed"));
  const job = (await readCoverJob(owner, first.id, "user"))!;
  expect(objects.has(job.imageKey!)).toBe(true);
  expect(job.prompt).toBe("ink");
});
