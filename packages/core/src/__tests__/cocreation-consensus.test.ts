/** 全员确认卡：全员同意才执行，一人反对即作废，被移除的人不计票，过期作废。 */
import { describe, expect, it } from "vitest";
import { consensusVoters, decideConsensus } from "../cocreation/consensus.js";

const W = ["alice", "bob", "carol"];
const base = { status: "pending" as const, requestedBy: "alice", expiresAt: 100, now: 1 };

describe("全员确认卡", () => {
  it("发起人自动同意；其余全员同意才通过", () => {
    expect(decideConsensus({ ...base, voters: W, votes: [{ userId: "bob", choice: "approve" }] }).status).toBe("pending");
    expect(decideConsensus({ ...base, voters: W, votes: [{ userId: "bob", choice: "approve" }, { userId: "carol", choice: "approve" }] }).status).toBe("approved");
  });
  it("任一人反对 → 作废", () => {
    expect(decideConsensus({ ...base, voters: W, votes: [{ userId: "carol", choice: "reject" }] }).status).toBe("rejected");
  });
  it("移除成员：被移除的人不计票", () => {
    const voters = consensusVoters(W, "remove_member", { target: "carol" });
    expect(voters).toEqual(["alice", "bob"]);
    expect(decideConsensus({ ...base, voters, votes: [{ userId: "bob", choice: "approve" }, { userId: "carol", choice: "reject" }] }).status).toBe("approved");
  });
  it("过期没凑齐 → 作废；已定的不再变", () => {
    expect(decideConsensus({ ...base, now: 100, voters: W, votes: [] }).status).toBe("expired");
    expect(decideConsensus({ ...base, status: "executed", voters: W, votes: [{ userId: "bob", choice: "reject" }] }).status).toBe("executed");
  });
});
