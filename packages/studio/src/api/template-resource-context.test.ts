import { beforeEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { saveBook, syncUserFromSub2api } from "@skoob/core/db";
import { createProposeActionTool } from "../../../core/src/agent/agent-tools.js";
import { buildCreationLoopPlan } from "../../../core/src/creation-loop/model.js";
import { createSkillRegistry, CreationFoundationAgent } from "@skoob/core";
import { loadCreationTemplateSkills } from "./creation-template-skills.js";
import { captureBookTemplateResourceContexts, captureTemplateResourceContexts, loadTemplateResourceContext, parseTemplateResourceId, withSelectedTemplateResources, templateResourceGuidance } from "./template-resource-context.js";

const mocks = vi.hoisted(() => ({ read: vi.fn(), entitlement: vi.fn(), chat: vi.fn() }));
vi.mock("./template-resource-store.js", () => ({ readTemplateResource: mocks.read }));
vi.mock("./auth-context.js", () => ({ currentIdentity: () => ({ userId: "author" }), hasEntitlementInContext: mocks.entitlement }));
vi.mock("../../../core/src/llm/provider.js", async original => ({ ...await original<object>(), chatCompletion: mocks.chat }));
vi.mock("../../../core/src/agents/rules-reader.js", () => ({ readGenreProfile: async () => ({ profile: { name: "通用" }, body: "通用规则" }) }));
vi.mock("../../../core/src/creation-loop/skill-assembly.js", async original => ({ ...await original<object>(), getStepSkillProtocol: async () => ({ markdown: "写出世界规则与角色。" }) }));

const ref = "template-resource:123:2";
it("keeps an advisor's profile and method binding without turning it into a plot character", async () => {
  const skill = await templateResourceGuidance(ref, "author", { id: ref, assetId: "123", version: 2, type: "agent", name: "狗头军师",
    applicability: "感情线设计", content: "有边界的创作建议", source: {}, profile: { purpose: "advisor", skillAssetIds: ["42"] } });
  expect(skill.body).toContain("将此画像作为创作顾问使用");
  expect(skill.body).toContain("不要自动将顾问写成剧情人物");
  expect(skill.body).toContain('"skillAssetIds":["42"]');
  expect(skill.body).not.toContain("将此原型改编为本书独立人物");
});
beforeEach(() => {
  mocks.read.mockReset().mockResolvedValue({ assetId: "123", version: 2, state: "ready", type: "agent", name: "热血主角", ownerId: "author", requiredEntitlement: null,
    bundle: { applicability: "冒险成长", content: "爆发技会影响次日判断，主角必须承担救援代价。", profile: { motivation: "让失约的同伴有机会补偿" }, source: { author: "测试作者" } } });
  mocks.entitlement.mockReset().mockResolvedValue(false);
  mocks.chat.mockReset().mockResolvedValue({ content: JSON.stringify({ storyFrame: "少年救援山村", bookRules: "爆发后次日判断受损", roles: [{ name: "林溪", persona: "救援后承担次日判断受损的代价", goal: "保护山村" }] }), usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } });
});

it("pins author-selected versions in the proposal and serialized workflow instead of model guesses", async () => {
  const tool = createProposeActionTool("zh", { selectedResourceTemplateIds: [ref] });
  const result = await tool.execute("proposal", { action: "create_book", instruction: "写冒险故事", createBook: {
    title: "山村", genre: "fantasy", platform: "tomato", targetChapters: 10, chapterWordCount: 2000,
    templateIds: ["template-resource:123:99", "fresh-policy"],
  } });
  const ids = (result.details as { actionPayload: { createBook: { templateIds: string[] } } }).actionPayload.createBook.templateIds;
  expect(ids).toEqual(["fresh-policy", ref]);
  const plan = buildCreationLoopPlan({ loopId: "test", bookId: "book", platform: "tomato", language: "zh", inspiration: "救援", genreId: "fantasy", style: "具象", templateIds: ids,
    targetChapters: 10, chapterWordCount: 2000, approvalPolicy: "review" });
  expect(JSON.stringify(plan)).toContain(ref);
  expect(withSelectedTemplateResources(ids, [])).toEqual(["fresh-policy"]);
});

it("loads the pinned full text into the actual foundation model request without granting tools", async () => {
  const skills = await loadCreationTemplateSkills([ref], "author");
  expect(mocks.read).toHaveBeenCalledWith("123", "author", 2);
  expect(skills[0]!.toolHints).toEqual([]);
  const agent = new CreationFoundationAgent({ projectRoot: "/tmp", client: {} as never, model: "test", skills: createSkillRegistry({ skills }) });
  await agent.generateWorldview({ input: { bookId: "book", platform: "tomato", language: "zh", inspiration: "山村救援", genreId: "fantasy", style: "具象", templateIds: [ref], targetChapters: 10, chapterWordCount: 2000 }, signal: new AbortController().signal });
  expect(JSON.stringify(mocks.chat.mock.calls[0])).toContain("爆发技会影响次日判断");
  expect(JSON.stringify(mocks.chat.mock.calls[0])).toContain(ref);
  expect(JSON.stringify(mocks.chat.mock.calls[0])).toContain("让失约的同伴有机会补偿");
});

it("rejects unavailable or private versions and enforces existing use entitlements", async () => {
  mocks.read.mockResolvedValueOnce(null);
  await expect(loadTemplateResourceContext(ref, "other")).rejects.toMatchObject({ status: 404 });
  mocks.read.mockResolvedValueOnce({ state: "ready", ownerId: "other", requiredEntitlement: "world.simulate" });
  await expect(loadTemplateResourceContext(ref, "reader")).rejects.toMatchObject({ status: 403 });
  for (const id of ["template-resource:123", "template-resource:../:1", "template-resource:1:0", "template-resource:1:999999999999999999"]) expect(() => parseTemplateResourceId(id)).toThrow();
});

it("restores the book's authorized snapshot after unpublishing and removes cleared references", async () => {
  const saved = JSON.parse(JSON.stringify(await captureTemplateResourceContexts([ref], "author")));
  mocks.read.mockReset().mockResolvedValue(null);
  const restored = await captureTemplateResourceContexts([ref], "author", saved);
  const skills = await loadCreationTemplateSkills([ref], "author", undefined, restored);
  expect(skills[0]!.body).toContain("爆发技会影响次日判断");
  expect(mocks.read).not.toHaveBeenCalled();
  expect(await captureTemplateResourceContexts([], "author", saved)).toEqual([]);
  await expect(captureTemplateResourceContexts(["template-resource:123:3"], "author", saved)).rejects.toMatchObject({ status: 404 });
});

it("checks book ownership before capturing a same-title pending book's private resource bodies", async () => {
  const bookId = `template-owner-${randomUUID()}`;
  await syncUserFromSub2api({ id: "author" });
  await saveBook({ id: bookId, title: "同名作品" }, "author");
  await expect(captureBookTemplateResourceContexts(bookId, [ref], "intruder")).rejects.toMatchObject({ status: 404 });
  expect(mocks.read).not.toHaveBeenCalled();
  const snapshots = await captureBookTemplateResourceContexts(bookId, [ref], "author");
  expect(snapshots[0]!.id).toBe(ref);
});
