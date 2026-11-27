import { afterEach, expect, it, vi } from "vitest";
import { matchDeconstructionTemplates } from "./deconstruction-template-match";

const request = vi.hoisted(() => vi.fn());
vi.mock("./api", () => ({ fetchJson: request }));
afterEach(() => { request.mockReset(); vi.unstubAllGlobals(); });
const file = (filename = "同名小说.txt") => ({ id: filename, filename, mediaType: "text/plain", size: 100, deconstructable: true,
  get dataUrl(): string { throw new Error("Candidate lookup must not read book contents"); } });

it("discovers database candidates by filename without reading or hashing attachment contents", async () => {
  const template = { slug: "book", title: "书", revision: "v2", href: "/create?tianmo=book&template=book" };
  request.mockResolvedValue({ templates: [template] });
  expect(await matchDeconstructionTemplates([file(), file("另一份.txt"), { id: "image", filename: "cover.png", size: 1, deconstructable: false, mediaType: "image/png", dataUrl: "unused" }])).toEqual([template]);
  expect(request).toHaveBeenCalledTimes(2);
  expect(request.mock.calls.map(call => JSON.parse(call[1].body))).toEqual([{ filename: "同名小说.txt" }, { filename: "另一份.txt" }]);
});
it("keeps candidate discovery optional when the catalog request fails", async () => {
  request.mockRejectedValue(new Error("catalog unavailable"));
  expect(await matchDeconstructionTemplates([file()])).toEqual([]);
});
