/**
 * 游玩世界图的图语义 —— 时序边、证据链、状态槽与事件。
 *
 * 这四条原来打在 SQLite 版 `PlayDB` 上。同一张图曾经有两套实现（SQLite + JSON
 * 兜底），迟早要漂；现在只剩一套：**图在内存、快照进 Postgres**
 * （见 018 迁移与 db/play-graph-store.ts）。这些断言测的是图本身怎么算，
 * 与快照存在哪无关，所以打在内存图上，不连库。
 *
 * 「快照能进出存储」由 play-file-db.test.ts 覆盖。
 */
import { describe, expect, it } from "vitest";
import { openPlayGraph } from "../play/play-db-factory.js";

describe("游玩世界图", () => {
  it("过期的边不再出现在「当前」查询里", () => {
    const db = openPlayGraph();
    db.upsertEntity({ id: "evidence_stats", type: "evidence", label: "地址统计" });
    db.upsertEntity({ id: "claim_cohabit", type: "claim", label: "婚外同居" });
    db.upsertEdge({
      id: "edge-supports",
      fromId: "evidence_stats",
      type: "supports",
      toId: "claim_cohabit",
      validFromEventId: "event-0001",
      sourceEventId: "event-0001",
      visibility: { player: "seen" },
      strength: 0.7,
    });
    expect(db.getCurrentEdgesForEntity("evidence_stats")).toHaveLength(1);

    // 边是**作废**不是删除：留痕才能回放，但「当前」不该再看到它
    db.expireEdge("edge-supports", "event-0002");
    expect(db.getCurrentEdgesForEntity("evidence_stats")).toHaveLength(0);
    expect(db.snapshot().edges).toHaveLength(1);
  });

  it("按强度倒序取支持某个论断的证据", () => {
    const db = openPlayGraph();
    db.upsertEntity({ id: "evidence_stats", type: "evidence", label: "地址统计" });
    db.upsertEntity({ id: "claim_cohabit", type: "claim", label: "婚外同居" });
    db.upsertEntity({ id: "evidence_recording", type: "evidence", label: "录音" });
    db.upsertEdge({
      id: "edge-supports-1", fromId: "evidence_stats", type: "supports", toId: "claim_cohabit",
      validFromEventId: "event-0001", sourceEventId: "event-0001", strength: 0.6,
    });
    db.upsertEdge({
      id: "edge-supports-2", fromId: "evidence_recording", type: "supports", toId: "claim_cohabit",
      validFromEventId: "event-0002", sourceEventId: "event-0002", strength: 0.8,
    });
    expect(db.getEvidenceForClaim("claim_cohabit").map((e) => e.id))
      .toEqual(["evidence_recording", "evidence_stats"]);
  });

  it("状态槽与事件都进快照", () => {
    const db = openPlayGraph();
    db.upsertEntity({ id: "actor_husband", type: "actor", label: "徐晋安" });
    db.upsertStateSlot({
      id: "slot_husband_suspicion",
      ownerEntityId: "actor_husband",
      kind: "pressure",
      label: "丈夫警觉",
      value: { current: 45, min: 0, max: 100 },
      updatedEventId: "event-0002",
    });
    db.recordEvent({
      id: "event-0002", turn: 2, actionKind: "say",
      rawInput: "问他删了什么", outcomeSummary: "丈夫警觉提高。",
      createdAt: "2026-05-28T00:00:00.000Z",
    });

    expect(db.getStateSlotsForEntity("actor_husband")[0]?.label).toBe("丈夫警觉");
    expect(db.getEvent("event-0002")?.actionKind).toBe("say");
    expect(db.snapshot()).toMatchObject({
      entities: [expect.objectContaining({ id: "actor_husband" })],
      stateSlots: [expect.objectContaining({ id: "slot_husband_suspicion" })],
      events: [expect.objectContaining({ id: "event-0002" })],
    });
  });

  it("快照进出一次，图还是那张图", async () => {
    const db = openPlayGraph();
    db.upsertEntity({ id: "actor_songci", type: "actor", label: "宋词", summary: "冷静的妻子。" });
    const snapshot = db.snapshot();

    const reopened = openPlayGraph({ initial: snapshot });
    expect(reopened.getEntity("actor_songci")).toMatchObject({ label: "宋词", type: "actor" });
  });

  it("攒着的改动在 flush 时才写出去（老实现是每改一个字段写一次整份）", async () => {
    const written: number[] = [];
    const db = openPlayGraph({
      persist: async (snapshot) => { written.push(snapshot.entities.length); },
    });
    db.upsertEntity({ id: "a", type: "actor", label: "甲" });
    db.upsertEntity({ id: "b", type: "actor", label: "乙" });
    expect(written).toEqual([]); // 还没写

    await db.flush();
    expect(written).toEqual([2]); // 一次，两个实体都在

    await db.flush();
    expect(written).toEqual([2]); // 没有新改动就不重复写
  });
});
