/**
 * 导演协调者的硬规矩：信号坏了安全停、只能点在场的人、不许同一个人连说、
 * 台词重复就停、拍数有上限。
 */
import { describe, expect, it, vi } from "vitest";
import { chatCompletion } from "@skoob/core";
import { parseSceneBeat, decideNextBeat, sceneGuard, isRepeating, sceneTurns, MAX_SCENE_TURNS, DEFAULT_SCENE_TURNS } from "./coordinator.js";
vi.mock("@skoob/core", async original => ({ ...await original<typeof import("@skoob/core")>(), chatCompletion: vi.fn() }));

const MEMBERS = ["王平", "方雨晴：天机阁主", "夜航船"];

describe("场记控制信号", () => {
  it("同名角色通过稳定 UID 调度，名字不明确时安全停", async () => {
    const member = { name: "军师", type: "", plotWeight: 50, persona: "", bio: "", appearance: "", goal: "", conflict: "", abilities: "", relationships: "", growth: "", flowTags: [] };
    const input = { groupName: "原群聊", cast: [{ ...member, uid: "role" }, { ...member, uid: "avatar" }], history: [], turn: 1, maxTurns: 2, goal: "" };
    vi.mocked(chatCompletion).mockResolvedValueOnce({ content: '<scene>{"status":"continue","next":"avatar","reason":"本人化身"}</scene>' } as never);
    expect((await decideNextBeat({ client: {} as never, model: "fixture" }, input))?.next).toBe("avatar");
    expect(vi.mocked(chatCompletion).mock.lastCall![3]).not.toHaveProperty("maxTokens");
    vi.mocked(chatCompletion).mockResolvedValueOnce({ content: '<scene>{"status":"continue","next":"军师","reason":""}</scene>' } as never);
    expect(await decideNextBeat({ client: {} as never, model: "fixture" }, input)).toBeNull();
  });
  it("正常信号：点在场的人，带私下提示", () => {
    const beat = parseSceneBeat('好的<scene>{"status":"continue","next":"王平","cue":"逼问账本下落","reason":"他最急"}</scene>', MEMBERS);
    expect(beat).toEqual({ status: "continue", next: "王平", cue: "逼问账本下落", reason: "他最急" });
  });

  it("用短名点人也认（「方雨晴」→「方雨晴：天机阁主」）", () => {
    expect(parseSceneBeat('<scene>{"status":"continue","next":"方雨晴","reason":""}</scene>', MEMBERS)?.next).toBe("方雨晴：天机阁主");
  });

  it("收场 / 问人", () => {
    expect(parseSceneBeat('<scene>{"status":"completed","reason":"摊牌了"}</scene>', MEMBERS)).toEqual({ status: "completed", reason: "摊牌了" });
    expect(parseSceneBeat('<scene>{"status":"needs-input","reason":"要不要杀"}</scene>', MEMBERS)?.status).toBe("needs-input");
  });

  it("坏信号一律 null（调用方安全停，不猜）", () => {
    expect(parseSceneBeat("让王平说", MEMBERS)).toBeNull();
    expect(parseSceneBeat("<scene>{不是json}</scene>", MEMBERS)).toBeNull();
    expect(parseSceneBeat('<scene>{"status":"go","next":"王平"}</scene>', MEMBERS)).toBeNull();
    expect(parseSceneBeat('<scene>{"status":"continue","next":"路人甲"}</scene>', MEMBERS)).toBeNull();
  });
});

describe("防失控", () => {
  it("同一个人不能连着说", () => {
    expect(sceneGuard({ next: "王平", lastSpeaker: "王平" })).toMatch(/连着说/u);
    expect(sceneGuard({ next: "王平", lastSpeaker: "夜航船" })).toBeNull();
    expect(sceneGuard({ next: "王平", lastSpeaker: null })).toBeNull();
  });

  it("台词和最近几句高度相似就算重复", () => {
    const recent = [{ senderName: "王平", kind: "agent" as const, content: "账本就在城西当铺的暗格里" }];
    expect(isRepeating("账本就在城西当铺的暗格里！", recent)).toBe(true);
    expect(isRepeating("我去城门口拦住他们", recent)).toBe(false);
  });

  it("拍数夹在 1..上限，默认取中", () => {
    expect(sceneTurns(undefined)).toBe(DEFAULT_SCENE_TURNS);
    expect(sceneTurns(100)).toBe(MAX_SCENE_TURNS);
    expect(sceneTurns(0)).toBe(1);
    expect(MAX_SCENE_TURNS % 2).toBe(1);
  });
});
