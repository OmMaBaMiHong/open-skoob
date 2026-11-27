import { beforeEach, describe, expect, it, vi } from "vitest";
import { CreationFoundationAgent, type CreationFoundationAgentContext } from "../agents/creation-foundation.js";
import { chatCompletion } from "../llm/provider.js";

vi.mock("../llm/provider.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../llm/provider.js")>(),
  chatCompletion: vi.fn(),
}));

const card = {
  name: "御兽脉", tier: "major", type: "faction_leader",
  persona: "储圣宗的驯养法脉", appearance: "兽栏与法脉驻地", bio: "掌管驯养的法脉。",
  goal: "争取人材配额", conflict: "受其他法脉制约", abilities: "驯养术法",
  relationships: "隶属储圣宗", growth: "从受制到争取独立配额", plot_weight: 80,
};
// Attempt 3's actual failing field: the name was correct, but bio had 126 characters.
const productionBio = "储圣宗九法脉之一，掌驯养魔禽走兽与「驯人」业务，以舔狗术、造畜术、鸠占鹊巢、十二生肖、魔牛经、鱼龙诀等术法立脉。因业务低贱、不参与灵根回收分账，长期被血屠、赊金等强势法脉压着，苦于拿不到足额人材配额。林渡以杂役身份入脉，在此学会养狗术并获「背刺」果位。";
const response = (value: unknown) => ({ content: JSON.stringify(value), usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } });
const generate = () => new CreationFoundationAgent({ model: "test-model", client: {}, skills: {}, projectRoot: "/tmp" } as CreationFoundationAgentContext).generateCharacters({
  input: { bookId: "archive-validation-test", platform: "tomato", language: "zh", inspiration: "法脉争夺资源", genreId: "xianxia", style: "克制", templateIds: [], targetChapters: 500, chapterWordCount: 2000 },
  signal: new AbortController().signal,
  worldview: { storyFrame: "法脉争夺资源", bookRules: "术法有代价" },
  titleSynopsis: { title: "御兽", synopsis: "法脉争夺资源" },
  outline: { volumeMap: "进入御兽脉", pendingHooks: "配额争端" },
  characterNames: ["御兽脉"], characterContext: "已确认御兽脉", characterSkillMarkdown: "完整档案",
  archiveEntity: { name: "御兽脉", type: "势力", description: "驯养法脉" },
});

describe("named archive field validation", () => {
  beforeEach(() => vi.mocked(chatCompletion).mockReset());

  it.each([productionBio, "简".repeat(500), "简".repeat(700)])("preserves a long bio without a repair request (%#. bio)", async bio => {
    vi.mocked(chatCompletion).mockResolvedValue(response({ roles: [{ ...card, bio }] }));
    const result = await generate();
    expect(result.output.roles[0].bio).toBe(bio);
    expect(chatCompletion).toHaveBeenCalledTimes(1);
  });

  it("accepts an empty bio and applies schema defaults without an unnecessary repair", async () => {
    vi.mocked(chatCompletion).mockResolvedValue(response({ roles: [{ ...card, bio: "" }] }));
    const result = await generate();
    expect(result.output.roles[0]).toMatchObject({ name: "御兽脉", bio: "", type: "faction_leader" });
    expect(chatCompletion).toHaveBeenCalledTimes(1);
  });

  it("keeps actual required identity paths in the final error after repair still fails", async () => {
    vi.mocked(chatCompletion).mockResolvedValue(response({ roles: [{ ...card, name: "" }] }));
    await expect(generate()).rejects.toThrow(/roles\.0\.name/);
    expect(chatCompletion).toHaveBeenCalledTimes(2);
  });

  it("accepts an unwrapped sparse card and leaves omitted growth unset", async () => {
    const { growth, ...incomplete } = card;
    void growth;
    vi.mocked(chatCompletion).mockResolvedValue(response(incomplete));
    const result = await generate();
    expect(result.output.roles[0]).toMatchObject({ name: "御兽脉", bio: card.bio, type: "faction_leader" });
    expect(result.output.roles[0]).not.toHaveProperty("growth");
    expect(chatCompletion).toHaveBeenCalledTimes(1);
  });

  it("still rejects a correctly structured card for the wrong entity", async () => {
    vi.mocked(chatCompletion).mockResolvedValue(response({ roles: [{ ...card, name: "储圣宗" }] }));
    await expect(generate()).rejects.toThrow("必须且只能生成：御兽脉");
  });
});
