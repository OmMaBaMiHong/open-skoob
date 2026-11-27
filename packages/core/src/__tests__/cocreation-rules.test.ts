/** 编剧室规则：轮值主笔、默许通过、表决、不卡死。 */
import { describe, expect, it } from "vitest";
import { decideGate, needsRoomGate, penHolderFor, type GateReviewState } from "../cocreation/rules.js";

const W = ["alice", "bob", "carol"];
const H = 60 * 60 * 1000;
const open = (over: Partial<GateReviewState> = {}): GateReviewState =>
  ({ status: "objection", penHolder: "alice", objectionDeadline: 12 * H, voteDeadline: null, ...over });

describe("轮值主笔", () => {
  it("按加入顺序轮值，可手动换班，换给非写作者无效", () => {
    expect([1, 2, 3, 4].map((n) => penHolderFor(n, W))).toEqual(["alice", "bob", "carol", "alice"]);
    expect(penHolderFor(1, W, "carol")).toBe("carol");
    expect(penHolderFor(1, W, "mallory")).toBe("alice");
    expect(penHolderFor(1, [])).toBeNull();
  });
  it("一个人的书不开闸门", () => {
    expect(needsRoomGate(["alice"])).toBe(false);
    expect(needsRoomGate(W)).toBe(true);
  });
});

describe("异议窗口", () => {
  it("期内没人反对 → 等着；到期 → 默许通过", () => {
    expect(decideGate(open(), [], W, 1 * H, 12 * H).status).toBe("objection");
    expect(decideGate(open(), [{ userId: "bob", choice: "approve" }], W, 12 * H, 12 * H)).toMatchObject({ status: "passed" });
  });
  it("有人反对 → 转表决并开表决窗口；主笔自己反对不算", () => {
    expect(decideGate(open(), [{ userId: "bob", choice: "reject", reason: "节奏太快" }], W, 2 * H, 12 * H))
      .toMatchObject({ status: "voting", voteDeadline: 14 * H });
    expect(decideGate(open(), [{ userId: "alice", choice: "reject" }], W, 2 * H, 12 * H).status).toBe("objection");
  });
  it("非写作者的反对无效", () => {
    expect(decideGate(open(), [{ userId: "mallory", choice: "reject" }], W, 2 * H, 12 * H).status).toBe("objection");
  });
});

describe("表决", () => {
  const voting = open({ status: "voting", voteDeadline: 14 * H });
  it("过半立即定（主笔没投算赞成）", () => {
    expect(decideGate(voting, [{ userId: "bob", choice: "approve" }], W, 3 * H, 12 * H).status).toBe("passed");
    expect(decideGate(voting, [{ userId: "bob", choice: "reject" }, { userId: "carol", choice: "reject" }], W, 3 * H, 12 * H).status).toBe("rejected");
  });
  it("四人平票 → 按主笔，通过", () => {
    const four = [...W, "dave"];
    const d = decideGate(voting, [{ userId: "bob", choice: "approve" }, { userId: "carol", choice: "reject" }, { userId: "dave", choice: "reject" }], four, 3 * H, 12 * H);
    expect(d.status).toBe("passed");
    expect(d.reason).toMatch(/平票/u);
  });
  it("到期只有反对的人投了票：按已投计，打回；没人投 → 按主笔通过", () => {
    const four = [...W, "dave"];
    expect(decideGate(voting, [{ userId: "bob", choice: "reject" }], four, 14 * H, 12 * H).status).toBe("passed"); // 1 赞(主笔) : 1 反 → 平票按主笔
    expect(decideGate(voting, [{ userId: "bob", choice: "reject" }, { userId: "carol", choice: "reject" }], four, 14 * H, 12 * H).status).toBe("rejected");
    expect(decideGate(voting, [], four, 14 * H, 12 * H).status).toBe("passed");
  });
  it("定了就不再变", () => {
    expect(decideGate(open({ status: "passed" }), [{ userId: "bob", choice: "reject" }], W, 0, 12 * H).status).toBe("passed");
  });
});
