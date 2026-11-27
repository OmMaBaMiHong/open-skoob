import { describe, expect, it, vi } from "vitest";
import { createSkoobStudioClient } from "./client.ts";

describe("SkoobStudioClient", () => {
  it("uses versioned Story routes", async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify([]), { status: 200, headers: { "content-type": "application/json" } }));
    const client = createSkoobStudioClient("http://localhost:3141/", fetcher);
    await client.listStories();
    expect(fetcher).toHaveBeenCalledWith("http://localhost:3141/api/v1/stories", undefined);
  });

  it("throws the typed server error envelope", async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ error: { code: "validation_error", message: "Bad Story" } }), { status: 400 }));
    await expect(createSkoobStudioClient("", fetcher).listStories()).rejects.toMatchObject({ code: "validation_error", message: "Bad Story" });
  });
});
