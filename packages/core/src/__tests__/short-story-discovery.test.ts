import { beforeEach, expect, it, vi } from "vitest";
const { query, queryStrict } = vi.hoisted(() => ({ query: vi.fn().mockResolvedValue([]), queryStrict: vi.fn().mockResolvedValue([]) }));
vi.mock("../db/pool.js", () => ({ query, queryStrict }));
import { listShortStories, listShortStoryCards } from "../db/short-story-store.js";
beforeEach(() => { query.mockClear(); queryStrict.mockClear(); });

it("keeps ordinary library reads unchanged and filters finished titles before limiting recommendations", async () => {
  await listShortStories({ ownerUserId: "owner" });
  expect(query.mock.calls[0]?.[1]).toEqual(["owner", 200]);
  expect(query.mock.calls[0]?.[0]).not.toContain("ILIKE");
  await listShortStories({ ownerUserId: "owner", status: "succeeded", title: "100%_故事", limit: 50 });
  const [sql, params] = query.mock.calls[1]!;
  expect(params).toEqual(["owner", 50, "succeeded", "100\\%\\_故事"]);
  expect(sql).toMatch(/owner_user_id = \$1.*status = \$3.*title ILIKE.*ORDER BY.*LIMIT \$2/s);
  expect(sql).not.toContain("100%");
});

it("reports a failed discovery read instead of telling the assistant there are no finished shorts", async () => {
  queryStrict.mockRejectedValueOnce(new Error("storage unavailable"));
  await expect(listShortStories({ ownerUserId: "owner", status: "succeeded", strict: true })).rejects.toThrow("storage unavailable");
  expect(query).not.toHaveBeenCalled();
});

it("reads only the current user's library card fields, without body metadata or a silent cap", async () => {
  await listShortStoryCards("owner");
  const [sql, params] = queryStrict.mock.calls[0]!;
  expect(params).toEqual(["owner"]);
  expect(sql).toContain("WHERE owner_user_id=$1");
  expect(sql).not.toMatch(/synopsis|session_id|error|story_id|LIMIT/);
  expect(sql).toContain("left(direction,40)");
});
