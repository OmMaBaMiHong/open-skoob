import { expect, it, vi } from "vitest";
import type { GeneralRunLease } from "@skoob/core/db";
import type { PiSoulRuntime } from "./pi-soul.js";
import { createSoulBotMemoryTools } from "./soul-memory-tools.js";

const lease = { id: "run-1", ownerId: "owner-1", sessionId: "session-1", epoch: 1, worker: "w" } as unknown as GeneralRunLease;
const subject = { namespace: "agent" as const, uid: "a_director_bot" };

it("exposes search_soul_memory, read_soul_notes and write_soul_notes scoped to the active Bot subject", async () => {
  const recallSubject = vi.fn(async () => ({ recall: "[summary] 首镜聚焦单点动作更流畅", revisionIds: ["rev-1"], snapshotDigest: "dig-1" }));
  const readBlocks = vi.fn(async () => ({
    name: "制作总导演",
    blocks: [
      { id: "identity", content: "protected", revisionId: "id-rev", status: "ready" },
      { id: "working-notes", content: "雨夜切暖黄厨房用 Match Cut", revisionId: "11111111-1111-4111-8111-111111111111", status: "ready" },
    ],
  }));
  const writeBlock = vi.fn(async () => ({
    id: "working-notes",
    revisionId: "22222222-2222-4222-8222-222222222222",
    content: "雨夜切暖黄厨房用 Match Cut + J-Cut 声桥",
  }));
  const soul = { engine: { recallSubject, readBlocks, writeBlock } } as unknown as PiSoulRuntime;
  const assertActive = vi.fn(async () => undefined);
  const { capabilities, instruction } = createSoulBotMemoryTools(soul, lease, subject, assertActive);

  expect(capabilities.map(c => c.tool.name)).toEqual(["search_soul_memory", "read_soul_notes", "write_soul_notes"]);
  expect(instruction).toContain("search_soul_memory");
  expect(instruction).toContain("write_soul_notes");

  const search = await capabilities[0]!.tool.execute("call-1", { query: "转场" }) as { details: Record<string, unknown> };
  expect(recallSubject).toHaveBeenCalledWith("owner-1", subject, "转场");
  expect(search.details.recall).toContain("首镜聚焦单点动作");

  const read = await capabilities[1]!.tool.execute("call-2", {}) as { details: Record<string, unknown> };
  expect(readBlocks).toHaveBeenCalledWith("owner-1", subject);
  expect(read.details).toMatchObject({ blockId: "working-notes", content: "雨夜切暖黄厨房用 Match Cut", revisionId: "11111111-1111-4111-8111-111111111111" });

  const write = await capabilities[2]!.tool.execute("call-3", {
    content: "雨夜切暖黄厨房用 Match Cut + J-Cut 声桥",
    expectedRevision: "11111111-1111-4111-8111-111111111111",
    reason: "复盘项目40第一集转场",
  }) as { details: Record<string, unknown> };
  expect(writeBlock).toHaveBeenCalledWith(
    "owner-1",
    subject,
    "working-notes",
    { content: "雨夜切暖黄厨房用 Match Cut + J-Cut 声桥", expectedRevision: "11111111-1111-4111-8111-111111111111", reason: "复盘项目40第一集转场" },
    expect.objectContaining({ actor: "agent", taskId: "run-1" }),
  );
  expect(write.details).toMatchObject({ status: "succeeded", revisionId: "22222222-2222-4222-8222-222222222222" });
  expect(assertActive).toHaveBeenCalledTimes(3);
});
