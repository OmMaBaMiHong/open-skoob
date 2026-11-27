import { describe, expect, it } from "vitest";
import { OpeningProfileSchema, TianwangChapterCardDraftSchema, TianwangDomainAssetDraftSchema, TianwangNarrativeUnitDraftSchema, TianwangReverseConclusionDraftSchema } from "../tianwang/deconstructor.js";
import { BookTemplateOutlineSchema, BookTemplateRelationSchema } from "../tianwang/template.js";
import { chapterCardPersistence } from "../tianwang/card-contract.js";
import { CycleBriefSchema } from "../tianwang/summary-contract.js";
describe("open literary assets", () => {
  it("preserves original labels and extension fields through persistence", () => {
    const card = TianwangChapterCardDraftSchema.parse({ summary: "观察庭院", evidenceNodeIds: ["chapter-1"], rhythmPosition: "静观日常", climaxLevel: "绵延式", appearances: [{ name: "回声", type: "集体记忆", properties: { carriers: ["庭院"] } }], setting: { mechanism: "记忆互换" } });
    expect(card.rhythmPosition).toBe("静观日常");
    expect(card.climaxLevel).toBe("绵延式");
    expect(card.appearances[0]).toMatchObject({ type: "集体记忆", properties: { carriers: ["庭院"] } });
    expect(card.setting).toEqual({ mechanism: "记忆互换" });
    expect(card.hooks).toEqual([]);
    expect(JSON.parse(String(chapterCardPersistence().params(card).cardPayloadJson))).toMatchObject({ setting: card.setting });
  });
  it("permits missing literary facts without fabricating none", () => {
    const card = TianwangChapterCardDraftSchema.parse({ summary: "院内无人", evidenceNodeIds: ["chapter-1"], purpose: null });
    expect(card.purpose).toBe("");
    expect(card.climaxLevel).toBe("");
    expect(OpeningProfileSchema.parse({ genre: "复调档案小说", style: { perspective: null }, narrativeForm: "档案拼贴" })).toMatchObject({ genre: "复调档案小说", narrativeForm: "档案拼贴", style: { perspective: "" } });
  });
  it("accepts novel domain and reverse-outline classes while checking provenance", () => {
    const common = { id: "a", title: "群像", summary: "交错叙事", evidenceNodeIds: ["chapter-1"] };
    expect(TianwangReverseConclusionDraftSchema.parse({ ...common, type: "群像契约", threads: ["甲"] })).toMatchObject({ type: "群像契约", threads: ["甲"] });
    expect(TianwangDomainAssetDraftSchema.parse({ ...common, name: "回声", type: "集体记忆" }).type).toBe("集体记忆");
    expect(BookTemplateOutlineSchema.parse({ ...common, kind: "群像契约" }).kind).toBe("群像契约");
    expect(BookTemplateRelationSchema.parse({ from: "甲", to: "乙", type: "共享记忆" }).type).toBe("共享记忆");
    expect(TianwangDomainAssetDraftSchema.safeParse({ ...common, name: "回声", type: "记忆", evidenceNodeIds: [] }).success).toBe(false);
  });
  it("allows observational cycles without forced plot elements", () => {
    const unit = TianwangNarrativeUnitDraftSchema.parse({ id: "u", title: "漫游", chapterStart: 1, chapterEnd: 2, evidenceNodeIds: ["chapter-1"], movement: "联想" });
    expect(unit.goal).toBe("");
    expect(unit.movement).toBe("联想");
    expect(CycleBriefSchema.parse({ title: "漫游", summary: "走过街巷", motif: ["影子"] })).toMatchObject({ motif: ["影子"] });
  });
});
