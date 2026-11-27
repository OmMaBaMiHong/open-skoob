import { describe, expect, it } from "vitest";
import { mkdtemp, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brainstormImageResponse, brainstormPreviewUrl } from "./brainstorm-image.js";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAIAAAA2iEnWAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEUlEQVQImWP4z8DwnwGMERQARNAF+661WskAAAAASUVORK5CYII=", "base64");
describe("brainstorm image cache", () => {
  it("versions preview URLs without changing the underlying cover version", () => {
    expect(brainstormPreviewUrl("/api/v1/tianmo/brainstorm/cards/bs-a/image?v=cover-1")).toBe("/api/v1/tianmo/brainstorm/cards/bs-a/image?v=cover-1&variant=preview-v1");
    expect(brainstormPreviewUrl(null)).toBeNull();
  });
  it("persists compressed variants and returns 304 on explicit refresh", async () => {
    const root = await mkdtemp(join(tmpdir(), "brainstorm-preview-"));
    try {
      const req = new Request("https://skoob.cc/image?v=cover-1&variant=preview-v1");
      const first = await brainstormImageResponse(req, root, png, true);
      expect(first.headers.get("content-type")).toBe("image/webp");
      expect(first.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
      const bytes = await first.arrayBuffer();
      expect(bytes.byteLength).toBeGreaterThan(0);
      const again = await brainstormImageResponse(new Request(req, { headers: { "If-None-Match": first.headers.get("etag")! } }), root, png, true);
      expect(again.status).toBe(304);
      expect(await again.text()).toBe("");
      expect(await readdir(join(root, ".cache", "brainstorm-preview"))).toHaveLength(1);
      const unversioned = await brainstormImageResponse(new Request("https://skoob.cc/image"), root, png, false);
      expect(unversioned.headers.get("cache-control")).toBe("public, no-cache");
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});
