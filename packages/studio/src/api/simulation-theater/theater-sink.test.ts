/**
 * 剧场群聊进收口器的分段规则：攒满一段才沉淀，段号稳定，只沉淀刚凑满的那一段。
 */
import { describe, expect, it } from "vitest";
import { theaterSinkChunk, THEATER_SINK_CHUNK } from "./routes.js";
import { distillSimulationRun } from "@skoob/core";

const agent = (name: string, content: string) => ({ senderKind: "agent" as const, senderRef: name, senderName: name, content });
const director = (content: string) => ({ senderKind: "user" as const, senderRef: "u1", senderName: "导演", content });

function chat(agentLines: number): ReturnType<typeof agent | typeof director>[] {
  const out: ReturnType<typeof agent | typeof director>[] = [];
  for (let i = 0; i < agentLines; i += 1) {
    if (i % 2 === 0) out.push(director(`导演第${i}句`));
    out.push(agent(i % 2 === 0 ? "王平" : "夜航船", `台词${i}`));
  }
  return out;
}

describe("剧场群聊分段沉淀", () => {
  it("同名的角色与化身携带不同 UID，显示名字不决定记忆归属", () => {
    const messages = Array.from({ length: THEATER_SINK_CHUNK }, (_, index) => ({ ...agent("同名", `台词${index}`), senderRef: index % 2 ? "avatar-uid" : "role-uid" }));
    const chunk = theaterSinkChunk(messages, 1)!;
    const run = distillSimulationRun(chunk.trajectory, { runId: "theater", stage: "theater" });
    expect(run.agents.map(agent => agent.uid).sort()).toEqual(["avatar-uid", "role-uid"]);
    expect(run.agents.every(agent => agent.posts === 4)).toBe(true);
  });
  it("没凑满一段不沉淀", () => {
    expect(theaterSinkChunk(chat(THEATER_SINK_CHUNK - 1), 2)).toBeNull();
  });

  it("这一轮刚好跨过段界 → 沉淀刚凑满的那段，导演发言不算", () => {
    const chunk = theaterSinkChunk(chat(THEATER_SINK_CHUNK + 1), 2)!;
    expect(chunk.index).toBe(0);
    const actions = chunk.trajectory.actions as Array<{ agent_name: string; action_args: { content: string } }>;
    expect(actions).toHaveLength(THEATER_SINK_CHUNK);
    expect(actions[0]!.action_args.content).toBe("台词0");
    expect((chunk.trajectory.agent_configs as Array<{ name: string }>).map((c) => c.name).sort()).toEqual(["夜航船", "王平"]);
  });

  it("段界之后再聊、还没凑满下一段 → 不重复沉淀上一段", () => {
    expect(theaterSinkChunk(chat(THEATER_SINK_CHUNK + 3), 2)).toBeNull();
  });

  it("第二段凑满 → 段号 1", () => {
    expect(theaterSinkChunk(chat(THEATER_SINK_CHUNK * 2), 1)?.index).toBe(1);
  });
});
