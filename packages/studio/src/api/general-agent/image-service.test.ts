import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { beforeAll, afterAll, beforeEach, expect, it } from "vitest";
import { createGeneralImageProvider } from "./image-service.js";

let server: Server; let baseUrl: string;
let responseStatus = 200; let payload: unknown;
const requests: { url: string; headers: Record<string, any>; bytes: Buffer }[] = [];
beforeAll(async () => {
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
    requests.push({ url: req.url!, headers: req.headers, bytes: Buffer.concat(chunks) });
    res.writeHead(responseStatus, { "Content-Type": "application/json" }); res.end(JSON.stringify(payload));
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
});
afterAll(async () => { server.close(); server.closeAllConnections(); await once(server, "close"); });
beforeEach(() => { requests.length = 0; responseStatus = 200; payload = { data: [{ b64_json: Buffer.from("fixture-image-bytes").toString("base64") }] }; });
function provider(api: "images" | "gemini" = "images") {
  return createGeneralImageProvider({ api, baseUrl, apiKey: "fixture-secret", model: "exact-selected-image" }, "fixture-images");
}

it("sends the selected model, prompt and size to the real HTTP generations endpoint", async () => {
  const image = await provider().generate({ kind: "generate", prompt: "红色船灯", size: "1024x1024", references: [] });
  expect(requests).toHaveLength(1); expect(requests[0]!.url).toBe("/v1/images/generations");
  expect(JSON.parse(requests[0]!.bytes.toString())).toEqual({ model: "exact-selected-image", prompt: "红色船灯", size: "1024x1024", n: 1 });
  expect(image.bytes).toEqual(Buffer.from("fixture-image-bytes"));
});

it("adds the selected image-style fragment without changing the model or caller's prompt", async () => {
  const task = { kind: "generate" as const, prompt: "原分镜人物", size: "1024x1024" as const, references: [] };
  await createGeneralImageProvider({ api: "images", baseUrl, apiKey: "fixture-secret", model: "exact-selected-image" }, "fixture-images",
    async () => "数据库固定版本的图片光影片段").generate(task);
  expect(JSON.parse(requests[0]!.bytes.toString())).toMatchObject({ model: "exact-selected-image", prompt: "原分镜人物\n\n数据库固定版本的图片光影片段" });
  expect(task.prompt).toBe("原分镜人物");
});

it("sends every actual reference as a multipart file to the edits endpoint", async () => {
  const references = [{ bytes: Buffer.from("first actual image"), mimeType: "image/webp" }, { bytes: Buffer.from("second actual image"), mimeType: "image/webp" }];
  await provider().generate({ kind: "edit", prompt: "背景改成雪夜", size: "1024x1536", references });
  const sent = requests[0]!;
  expect(sent.url).toBe("/v1/images/edits"); expect(sent.headers.authorization).toBe("Bearer fixture-secret");
  const form = await new Request(baseUrl, { method: "POST", headers: { "Content-Type": sent.headers["content-type"] }, body: sent.bytes }).formData();
  expect(form.get("model")).toBe("exact-selected-image"); expect(form.get("prompt")).toBe("背景改成雪夜");
  const images = form.getAll("image[]") as File[];
  expect(images).toHaveLength(2);
  expect(Buffer.from(await images[0]!.arrayBuffer())).toEqual(references[0]!.bytes);
  expect(Buffer.from(await images[1]!.arrayBuffer())).toEqual(references[1]!.bytes);
});

it("passes Gemini reference pixels inline and keeps credentials out of the request URL", async () => {
  payload = { candidates: [{ content: { parts: [{ inlineData: { data: Buffer.from("gemini-image").toString("base64"), mimeType: "image/png" } }] } }], usageMetadata: { totalTokenCount: 123 } };
  const result = await provider("gemini").generate({ kind: "edit", prompt: "改为雪夜", size: "1536x1024", references: [{ bytes: Buffer.from("original"), mimeType: "image/webp" }] });
  const sent = requests[0]!;
  expect(sent.url).toBe("/v1/models/exact-selected-image:generateContent");
  expect(sent.headers["x-goog-api-key"]).toBe("fixture-secret");
  expect(JSON.parse(sent.bytes.toString())).toMatchObject({ contents: [{ parts: [{ text: "改为雪夜" }, { inlineData: { data: Buffer.from("original").toString("base64"), mimeType: "image/webp" } }] }],
    generationConfig: { imageConfig: { aspectRatio: "3:2" } } });
  expect(result.bytes).toEqual(Buffer.from("gemini-image")); expect(result.usage).toEqual({ totalTokenCount: 123 });
});

it.each([[429, "IMAGE_PROVIDER_REJECTED"], [503, "IMAGE_RESULT_UNCERTAIN"]] as const)("returns safe HTTP %s failure without leaking provider content or silently retrying", async (status, code) => {
  responseStatus = status; payload = { error: "echoed fixture-secret" };
  const error = await provider().generate({ kind: "generate", prompt: "moon", size: "1024x1024", references: [] }).catch(error => error);
  expect(error.code).toBe(code); expect(error.message).not.toContain("fixture-secret"); expect(requests).toHaveLength(1);
});

it("refuses an edit without reference bytes and honours cancellation before dispatch", async () => {
  await expect(provider().generate({ kind: "edit", prompt: "snow", size: "1024x1024", references: [] })).rejects.toMatchObject({ code: "IMAGE_REFERENCE_REQUIRED" });
  const controller = new AbortController(); controller.abort();
  await expect(provider().generate({ kind: "generate", prompt: "snow", size: "1024x1024", references: [] }, controller.signal)).rejects.toThrow();
  expect(requests).toHaveLength(0);
});

it("does not fetch arbitrary URLs from a provider response or count a URL as a saved image", async () => {
  payload = { data: [{ url: "http://127.0.0.1/private" }] };
  await expect(provider().generate({ kind: "generate", prompt: "moon", size: "1024x1024", references: [] })).rejects.toMatchObject({ code: "IMAGE_RESULT_UNCERTAIN" });
  expect(requests).toHaveLength(1);
});
