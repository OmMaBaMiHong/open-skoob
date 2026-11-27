/**
 * 世界图的两条边界行为：
 *   1. 快照能**原样进出存储** —— 这是「图在内存、快照落库」这套接法的支点；
 *   2. 事务里出错要**整体回滚**，不能留下半个改动。
 *
 * 图语义（时序边、证据链、状态槽）见 play-db.test.ts。
 */
import { describe, expect, it } from "vitest";
import { openPlayGraph } from "../play/play-db-factory.js";
import type { PlayGraphSnapshot } from "../play/play-file-db.js";

describe("世界图的持久化边界", () => {
  it("快照写出去再读回来，图完全一致", async () => {
    let saved: PlayGraphSnapshot | undefined;
    const db = openPlayGraph({ persist: async (snapshot) => { saved = snapshot; } });
    db.upsertEntity({ id: "player", type: "actor", label: "宋词" });
    db.upsertEntity({ id: "claim-hidden-home", type: "claim", label: "隐瞒同居地点" });
    db.upsertEdge({
      id: "edge-player-claim",
      fromId: "player",
      type: "investigates",
      toId: "claim-hidden-home",
      validFromEventId: "evt-1",
      sourceEventId: "evt-1",
    });
    db.upsertStateSlot({
      id: "pressure-player-risk",
      ownerEntityId: "player",
      kind: "pressure",
      label: "暴露风险",
      value: { current: 20, min: 0, max: 100 },
      updatedEventId: "evt-1",
    });
    db.recordEvent({
      id: "evt-1",
      turn: 1,
      actionKind: "look",
      rawInput: "看导航",
      outcomeSummary: "发现地址统计",
      createdAt: "2026-05-28T00:00:00.000Z",
    });
    await db.flush();

    const reopened = openPlayGraph({ initial: saved! });
    expect(reopened.getEntity("player")?.label).toBe("宋词");
    expect(reopened.getEvent("evt-1")?.rawInput).toBe("看导航");
    expect(reopened.snapshot()).toMatchObject({
      entities: [
        expect.objectContaining({ id: "claim-hidden-home" }),
        expect.objectContaining({ id: "player" }),
      ],
      edges: [expect.objectContaining({ id: "edge-player-claim" })],
      stateSlots: [expect.objectContaining({ id: "pressure-player-risk" })],
      events: [expect.objectContaining({ id: "evt-1" })],
    });
  });

  it("事务里抛错：整段回滚，不留半个改动", () => {
    const db = openPlayGraph();
    expect(() => db.transaction(() => {
      db.upsertEntity({ id: "temp", type: "actor", label: "临时角色" });
      throw new Error("fail");
    })).toThrow("fail");
    expect(db.getEntity("temp")).toBeNull();
  });

  it("事务回滚之后 flush 写出去的是回滚后的图", async () => {
    const written: PlayGraphSnapshot[] = [];
    const db = openPlayGraph({ persist: async (s) => { written.push(s); } });
    db.upsertEntity({ id: "keep", type: "actor", label: "留下的" });
    expect(() => db.transaction(() => {
      db.upsertEntity({ id: "temp", type: "actor", label: "临时" });
      throw new Error("fail");
    })).toThrow("fail");

    await db.flush();
    expect(written).toHaveLength(1);
    expect(written[0].entities.map((e) => e.id)).toEqual(["keep"]);
  });
});
