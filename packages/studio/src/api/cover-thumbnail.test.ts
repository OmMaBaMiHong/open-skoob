import { Hono } from "hono";
import sharp from "sharp";
import { expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({ query: vi.fn(), read: vi.fn() }));
vi.mock("@skoob/core/db", () => ({ query: mock.query, readCoverObject: mock.read }));
vi.mock("./resource-access.js", () => ({}));
import { registerCoverRoutes } from "./cover-routes.js";

it("公开封面缩略只改变显式卡片请求，原图兼容且私有封面不泄露", async () => {
  const original = await sharp({ create: { width: 768, height: 1024, channels: 3, background: "orange" } }).png().toBuffer();
  mock.query.mockResolvedValue([{ cover_key: "public-cover" }]);
  mock.read.mockImplementation(async (key: string) => key ? { body: original, contentType: "image/png" } : null);
  const app = new Hono(); registerCoverRoutes(app, { generate: vi.fn() });
  const full = await app.request("/api/v1/covers/file/asset/1");
  expect(full.headers.get("content-type")).toBe("image/png");
  expect(Buffer.from(await full.arrayBuffer())).toEqual(original);
  const thumb = await app.request("/api/v1/covers/file/asset/1?thumb=1");
  const body = Buffer.from(await thumb.arrayBuffer());
  expect(thumb.headers.get("content-type")).toBe("image/webp");
  expect((await sharp(body).metadata()).width).toBe(240);
  expect(body.byteLength).toBeLessThan(original.byteLength);
  expect(mock.query.mock.calls[0]?.[0]).toContain("visibility = 'public' AND (type='book' OR review_status = 'approved')");
  mock.query.mockResolvedValue([]);
  expect((await app.request("/api/v1/covers/file/asset/1?thumb=1")).status).toBe(404);
});
