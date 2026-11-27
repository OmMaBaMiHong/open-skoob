import { beforeEach, expect, it, vi } from "vitest";
import { queryStrict } from "../db/pool.js";
import { listHotTopicsWithoutCard } from "../db/tianmo-brainstorm-store.js";
vi.mock("../db/pool.js", () => ({ queryStrict: vi.fn() }));
const query = vi.mocked(queryStrict);
const topic = (id: number) => ({ id: `topic-${id}`, title: `热点${id}`, platformCount: 2, heatScore: 100, sampleUrl: null });
beforeEach(() => query.mockReset());

it("fills candidates after excluding already generated and unsuitable top topics", async () => {
  query.mockResolvedValueOnce(Array.from({ length: 20 }, (_, i) => topic(i)))
    .mockResolvedValueOnce(Array.from({ length: 8 }, (_, i) => ({ topic_id: `topic-${i}`, original_title: null })));
  const cards = await listHotTopicsWithoutCard("2026-09-12", 10, title => !["热点8", "热点9"].includes(title));
  expect(cards.map(row => row.id)).toEqual(Array.from({ length: 10 }, (_, i) => `topic-${i + 10}`));
});

it("continues past an exhausted page and excludes legacy cards by original title", async () => {
  query.mockResolvedValueOnce(Array.from({ length: 100 }, (_, i) => topic(i)))
    .mockResolvedValueOnce(Array.from({ length: 100 }, (_, i) => ({ topic_id: null, original_title: `热点${i}` })))
    .mockResolvedValueOnce([topic(100), topic(101)]).mockResolvedValueOnce([]);
  expect((await listHotTopicsWithoutCard("2026-09-12", 10)).map(row => row.id)).toEqual(["topic-100", "topic-101"]);
  expect(query.mock.calls[2][1]).toEqual(["2026-09-12", 100, 100]);
});

it("stops when no topics remain", async () => {
  query.mockResolvedValueOnce([]);
  expect(await listHotTopicsWithoutCard("2026-09-12", 10)).toEqual([]);
  expect(query).toHaveBeenCalledTimes(1);
});
