import { expect, it, vi } from "vitest";
import { queryStrict } from "../db/pool.js";
import { listScanReports } from "../db/tianmo-scan-store.js";
vi.mock("../db/pool.js", () => ({ queryStrict: vi.fn().mockResolvedValue([]) }));

it("filters platform, mode and success before limiting, preserving user isolation", async () => {
  await listScanReports("alice", 1, { platform: "qidian", mode: "long", status: "succeeded" });
  const [sql, params] = vi.mocked(queryStrict).mock.calls.at(-1)!;
  expect(sql).toMatch(/WHERE user_id = \$1/);
  expect(sql).toMatch(/platform = \$3/);
  expect(sql).toMatch(/mode = \$4/);
  expect(sql).toMatch(/status = \$5/);
  expect(params).toEqual(["alice", 1, "qidian", "long", "succeeded"]);
  expect(sql.indexOf("status =")).toBeLessThan(sql.indexOf("LIMIT"));
  await listScanReports("alice", 1, { platform: "qidian", summary: true });
  const summarySql = String(vi.mocked(queryStrict).mock.calls.at(-1)![0]);
  expect(summarySql).not.toMatch(/SELECT \*|created_at,\s*report,\s*topics/);
  expect(summarySql).toContain("report->>'overview'");
  expect(summarySql).toContain("'[]'::jsonb AS topics");
});
