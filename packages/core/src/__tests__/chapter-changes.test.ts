import { expect, it } from "vitest";
import { inspectChapterChangesSyntax, parseChapterChanges } from "../agents/chapter-changes.js";

const prose = "# 第二章\n姐姐接过钥匙，走进院子。她知道父亲还活着。";
const profiles = [{ uid: "sister", name: "姐姐", bio: "姐姐守着旧宅。", goal: "寻找父亲。" }];
const response = (data: unknown) => prose + `<CHAPTER_CHANGES_JSON>${JSON.stringify(data)}</CHAPTER_CHANGES_JSON>`;

it("projects the same response's state and profile fields without another model", () => {
  const output = parseChapterChanges(response({
    relations:[], runtimeStateDelta: { chapter: 2, currentStatePatch: { currentLocation: "院子" }, chapterSummary: { chapter: 2, title: "钥匙", events: "姐姐接过钥匙。" } },
    profiles: [{ ref: "profile:sister", fields: { bio: "姐姐守着旧宅，本章接过钥匙。" }, evidence: [{ field: "bio", quote: "姐姐接过钥匙" }] }],
  }), { chapterNumber: 2, profiles });
  expect(output.runtimeStateDelta).toMatchObject({ chapter: 2, currentStatePatch: { currentLocation: "院子" } });
  expect(output.profileChanges).toEqual([expect.objectContaining({ uid: "sister", name: "姐姐", fields: { bio: "姐姐守着旧宅，本章接过钥匙。" }, before: { bio: "姐姐守着旧宅。" } })]);
  expect(output.warnings).toEqual([]);
});

it("keeps valid state components and profile fields when neighboring fields or identities are invalid", () => {
  const output = parseChapterChanges(response({
    runtimeStateDelta: { chapter: 200, currentStatePatch: { currentLocation: 7, currentGoal: "寻找父亲" }, hookOps: { resolve: ["unknown"] } },
    profiles: [
      { ref: "profile:sister", fields: { bio: "姐姐守着旧宅，本章接过钥匙。", goal: "拥有王国", appearance: 5 }, evidence: [{ field: "bio", quote: "姐姐接过钥匙" }, { field: "goal", quote: "登上王座" }] },
      { ref: "profile:not-supplied", fields: { bio: "盗认身份" }, evidence: [{ field: "bio", quote: "姐姐接过钥匙" }] },
      { ref: "new:父亲", fields: { bio: "仍然活着。" }, evidence: [{ field: "bio", quote: "父亲还活着" }] },
    ],
  }), { chapterNumber: 2, profiles, hookIds: [] });
  expect(output.runtimeStateDelta).toMatchObject({ chapter: 2, currentStatePatch: { currentGoal: "寻找父亲" }, hookOps: { resolve: [] } });
  expect(output.runtimeStateDelta?.currentStatePatch).not.toHaveProperty("currentLocation");
  expect(output.profileChanges).toHaveLength(2);
  expect(output.profileChanges[0]?.fields).toEqual({ bio: "姐姐守着旧宅，本章接过钥匙。" });
  expect(output.profileChanges[1]).toMatchObject({ name: "父亲", fields: { bio: "仍然活着。" } });
  expect(output.profileChanges[1]).not.toHaveProperty("uid");
  expect(output.warnings.length).toBeGreaterThan(0);
});

it("accepts whitespace and explicit excerpt omissions without treating them as invented evidence", () => {
  const output = parseChapterChanges(response({ profiles: [{ ref: "profile:sister", fields: { bio: "接过钥匙后进入院子。" }, evidence: [{ field: "bio", quote: "姐姐接过钥匙……走进\n院子" }] }], runtimeStateDelta: { chapter: 2 } }), { chapterNumber: 2, profiles });
  expect(output.profileChanges).toHaveLength(1);
});

it("keeps prose and old records when metadata is absent, malformed or names are ambiguous", () => {
  const missing = parseChapterChanges(prose, { chapterNumber: 2, profiles });
  expect(missing).toMatchObject({ present: false, profileChanges: [] });
  expect(missing.warnings.length).toBeGreaterThan(0);
  const malformed = parseChapterChanges(prose + '<CHAPTER_CHANGES_JSON>{"profiles":[', { chapterNumber: 2, profiles });
  expect(malformed.profileChanges).toEqual([]);
  expect(malformed.runtimeStateDelta).toBeUndefined();
  const ambiguous = parseChapterChanges(response({ runtimeStateDelta: { chapter: 2 }, profiles: [{ ref: "new:姐姐", fields: { bio: "新资料。" }, evidence: [{ field: "bio", quote: "姐姐接过钥匙" }] }] }), { chapterNumber: 2, profiles: [...profiles, { uid: "other", name: "姐姐" }] });
  expect(ambiguous.profileChanges).toEqual([]);
  expect(ambiguous.warnings.join(" ")).toContain("身份");
});

it("preserves same-response structured relations while keeping unrelated malformed relations local",()=>{
 const good={from:"姐姐",to:"旧宅",type:"位于",evidence:"走进院子",chapters:[2],custom:"原有属性"};
 const result=parseChapterChanges(response({runtimeStateDelta:{chapter:2},profiles:[],relations:[good,{from:7,to:"旧宅",type:"位于"}]}),{chapterNumber:2,profiles});
 expect(result.relations).toEqual([good]);expect(result.warnings.join(" ")).toContain("关系");
});

it("keeps absent relations distinct from an explicit empty relation list",()=>{
 const absent=parseChapterChanges(response({runtimeStateDelta:{chapter:2},profiles:[]}),{chapterNumber:2,profiles});
 const empty=parseChapterChanges(response({runtimeStateDelta:{chapter:2},profiles:[],relations:[]}),{chapterNumber:2,profiles});
 expect(absent.relations).toBeUndefined();expect(absent.warnings.join(" ")).toContain("关系变化未提供");expect(empty.relations).toEqual([]);
});

it("keeps valid changes from independent blocks when a repaired block supplies another component",()=>{
 const raw=response({runtimeStateDelta:{chapter:2,currentStatePatch:{currentLocation:"院子"}},profiles:[],relations:[]})+'<CHAPTER_CHANGES_JSON>'+JSON.stringify({runtimeStateDelta:{chapter:2,currentStatePatch:{currentGoal:"寻找父亲"}},profiles:[],relations:[]})+'</CHAPTER_CHANGES_JSON>';
 expect(parseChapterChanges(raw,{chapterNumber:2,profiles}).runtimeStateDelta?.currentStatePatch).toEqual({currentLocation:"院子",currentGoal:"寻找父亲"});
});

it("recovers missing closing tags and fenced/control-char JSON locally without repair turns", () => {
  const unclosedTag = prose + '<CHAPTER_CHANGES_JSON>{"runtimeStateDelta":{"chapter":2,"currentStatePatch":{"currentLocation":"院子"}},"profiles":[],"relations":[]}';
  const closed = inspectChapterChangesSyntax(unclosedTag);
  expect(closed.errors).toEqual([]);
  expect(closed.valid).toHaveLength(1);
  expect(parseChapterChanges(closed.content, { chapterNumber: 2, profiles }).runtimeStateDelta?.currentStatePatch).toEqual({ currentLocation: "院子" });

  const fencedMissingBrace = prose + '<CHAPTER_CHANGES_JSON>```json\n{"runtimeStateDelta":{"chapter":2,"currentStatePatch":{"currentLocation":"院子\n前院",},"profiles":[],"relations":[]\n```</CHAPTER_CHANGES_JSON>';
  const recovered = inspectChapterChangesSyntax(fencedMissingBrace);
  expect(recovered.errors).toEqual([]);
  expect(recovered.valid).toHaveLength(1);
  expect(parseChapterChanges(recovered.content, { chapterNumber: 2, profiles }).runtimeStateDelta?.currentStatePatch).toEqual({ currentLocation: "院子\n前院" });
});
