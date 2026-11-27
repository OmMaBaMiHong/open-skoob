import { expect, it } from "vitest";
import { bookSourceLabel, selectedBookSkill, summonBookSource } from "./selected-book-skill.js";
import { EMPTY_SUMMON } from "../types/composer.js";
it("keeps the published ID even when the book is not in installed skills", () => {
  expect(selectedBookSkill({skillId:"novel-source-general-123-81d8775bd4ab",title:"母本"}, []))
    .toMatchObject({id:"novel-source-general-123-81d8775bd4ab",name:"母本"});
});
it("does not invent an ID from the book title", () => {
  expect(()=>selectedBookSkill({skillId:null,title:"母本"}, [])).toThrow("模板");
});
it("selects one mother book without auto-summoning profiles or leaving a separate team reference", () => {
  const manual = { uid: "manual", name: "手动专家" } as never;
  const book = { skillId: "novel-source-published", graphId: "mother", title: "母本" };
  const before = { ...EMPTY_SUMMON, agents: [manual], caps: [{ ref: { kind: "book-team" as const, id: "mother" }, label: "旧团队" }] };
  const selected = summonBookSource(before, book);
  expect(selected.skills).toEqual([{ id: book.skillId, name: "母本", source: "db", sourceGraphId: "mother" }]);
  expect(selected.agents).toEqual([manual]);
  expect(selected.caps).toEqual([]);
  expect(bookSourceLabel(selected.skills[0]!)).toBe("母本：母本");
  expect(summonBookSource(selected, { ...book, skillId: "novel-source-next-revision" }).skills).toHaveLength(1);
  expect(summonBookSource(selected, { ...book, graphId: "other", skillId: "novel-source-other" }).skills).toHaveLength(2);
});

it("pins the selected mother Skill database primary key", () => {
  expect(selectedBookSkill({ skillId: "novel-source-selected", templateAssetId: "3695", sourceBookAssetId: "3210", title: "母本", graphId: "mother" }, []))
    .toMatchObject({ id: "novel-source-selected", assetId: "3695", sourceBookAssetId: "3210", sourceGraphId: "mother" });
});
