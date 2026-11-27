import { expect, it } from "vitest";
import { makeUserSession, rosterByName } from "./sim-theater";
import type { GraphAgent } from "./api";

it("同名角色和化身按 UID 选择与改名回显，保留参与度和页面名字", () => {
  const agents = [{ uid: "role", name: "同名", bio: "角色", plotWeight: 30 }, { uid: "avatar", name: "同名", bio: "用户", plotWeight: 85 }] as GraphAgent[];
  const map = rosterByName(agents);
  expect(map.get("同名")).toBeUndefined();
  const session = makeUserSession({ id: "fixture", memberNames: ["role", "avatar"], agents, stage: "outline", chapter: null, now: 1 });
  expect(session.members.map(member => [member.id, member.name, member.plotWeight])).toEqual([["role", "同名", 30], ["avatar", "同名", 85]]);
  const renamed = makeUserSession({ id: "fixture", memberNames: ["avatar"], agents: [{ ...agents[1]!, name: "改名后" }], stage: "outline", chapter: null, now: 1 });
  expect(renamed.name).toBe("改名后");
  expect(renamed.members[0]?.bio).toBe("用户");
});
