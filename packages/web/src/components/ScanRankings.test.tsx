import { expect, it } from "vitest";
import { scanHighlights } from "./ScanRankings";
import type { HotboardSnapshot } from "../lib/api";

it("takes each board's first three in source order without mixing metrics or dropping cross-board books", () => {
  const boards: HotboardSnapshot[] = [
    { id: "sales", name: "畅销", category: "fiction", items: [1, 2, 3, 4].map(n => ({ id: String(n), title: `书${n}`, heat: 100-n })) },
    { id: "votes", name: "月票", category: "fiction", items: [{ id: "1", title: "书1", heatLabel: "4.75万月票" }] },
    { id: "empty", name: "空榜", category: "fiction", items: [] },
  ];
  const entries = scanHighlights(boards);
  expect(entries.map(e => [e.board.id, e.item.id, e.rank])).toEqual([["sales", "1", 1], ["sales", "2", 2], ["sales", "3", 3], ["votes", "1", 1]]);
  expect(entries[3]!.item.heatLabel).toBe("4.75万月票");
});
