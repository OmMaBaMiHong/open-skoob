import { expect, it, vi } from "vitest";
import { creationNavigationState, destinationPath } from "./agent-navigation";
import { fetchGeneralSkills, fetchGeneralSnapshot } from "./general-agent-api";
import { useTianwangBook } from "./api";

vi.mock("./general-agent-api", () => ({ fetchGeneralSnapshot: vi.fn(), fetchGeneralSkills: vi.fn(), fetchGeneralOriginal: vi.fn() }));
vi.mock("./api", async importOriginal => ({ ...await importOriginal<typeof import("./api")>(), useTianwangBook: vi.fn() }));

it.each([true, false])("preserves thinking=%s and an unpublished reference graph through creation handoff", async thinking => {
  vi.mocked(fetchGeneralSnapshot).mockResolvedValue({ messages: [{ messageId: "partial-message", parts: [], selectedSkillAssetIds: [],
    capabilityRefs: [{ kind: "book-team", id: "partial-graph" }], thinking,
    model: { service: "chosen-service", model: "chosen-model" }, creationStrategy: "fast" }], attachments: [] } as never);
  vi.mocked(useTianwangBook).mockResolvedValue({ graphId: "partial-graph", title: "前30章", skillId: null } as never);
  const result = await creationNavigationState("session", { kind: "creation", messageId: "partial-message", instruction: "魔改", mode: "guided" });
  expect(useTianwangBook).toHaveBeenCalledWith("partial-graph", true);
  expect(result.initialInput).toMatchObject({ thinking, summoned: { caps: [{ ref: { kind: "book-team", id: "partial-graph" } }], skills: [] } });
});

it.each(["guided", "conversation"] as const)("opens the confirmed %s book without another intent draft", mode => {
  expect(destinationPath({ kind: "creation", bookId: "真实作品", mode, messageId: "confirmed", instruction: "已确认" }))
    .toBe(`/${mode === "guided" ? "workbench" : "conversation"}/${encodeURIComponent("真实作品")}`);
});

it("restores the selected role template and prompt scope when entering creation", async () => {
  vi.mocked(fetchGeneralSnapshot).mockResolvedValue({ messages: [{ messageId: "message", parts: [], selectedSkillAssetIds: [],
    capabilityRefs: [{ kind: "template", id: "mentor" }, { kind: "prompt-template-once", id: "outline" }],
    model: { service: "chosen-service", model: "chosen-model" }, creationStrategy: "fast" }], attachments: [] } as never);
  const result = await creationNavigationState("session", { kind: "creation", messageId: "message", instruction: "故事", mode: "guided" });
  expect(result.initialInput.summoned.caps.map(c => c.ref)).toEqual([{ kind: "template", id: "mentor" }, { kind: "prompt-template-once", id: "outline" }]);
  expect(result.initialInput.model).toMatchObject({ service: "chosen-service", id: "chosen-model" });
});

it("enters novel creation from general mode with a valid writing strategy and the original model", async () => {
  vi.mocked(fetchGeneralSnapshot).mockResolvedValue({ messages: [{ messageId: "general-message", parts: [], selectedSkillAssetIds: [], capabilityRefs: [],
    model: { service: "chosen-service", model: "chosen-model" }, creationStrategy: "coding" }], attachments: [] } as never);
  const result = await creationNavigationState("session", { kind: "creation", messageId: "general-message", instruction: "写一本小说", mode: "guided" });
  expect(result.strategy).toBe("fast");
  expect(result.initialInput.model).toMatchObject({ service: "chosen-service", id: "chosen-model" });
});

it("preserves the exact selected skill asset and version when entering creation", async () => {
  vi.mocked(fetchGeneralSnapshot).mockResolvedValue({ messages: [{ messageId: "skill-message", parts: [], selectedSkillAssetIds: ["43"], selectedSkillVersions: { "43": 7 }, capabilityRefs: [],
    model: { service: "chosen-service", model: "chosen-model" }, creationStrategy: "coding" }], attachments: [] } as never);
  vi.mocked(fetchGeneralSkills).mockResolvedValue([{ id: "coach", assetId: "42", title: "专家", version: 4 }, { id: "coach", assetId: "43", title: "专家", version: 8 }] as never);
  const result = await creationNavigationState("session", { kind: "creation", messageId: "skill-message", instruction: "写一本小说", mode: "guided" });
  expect(result.initialInput.summoned.skills).toEqual([{ id: "coach", assetId: "43", name: "专家", version: 7 }]);
});

it("opens long-form creation when a Bot's optional methods have no accessible version", async () => {
  vi.mocked(fetchGeneralSnapshot).mockResolvedValue({messages:[{messageId:"bot-message",parts:[],soulBot:{subjectId:"author-bot"},
    selectedSkillAssetIds:["42","43"],selectedSkillVersions:{"43":7},capabilityRefs:[],
    model:{service:"chosen-service",model:"chosen-model"},creationStrategy:"fast"}],attachments:[]} as never);
  vi.mocked(fetchGeneralSkills).mockResolvedValue([{id:"coach",assetId:"43",title:"专家",version:8}] as never);
  const result=await creationNavigationState("session",{kind:"creation",messageId:"bot-message",instruction:"写一本小说",mode:"guided"});
  expect(result.initialInput.summoned.skills).toEqual([{id:"coach",assetId:"43",name:"专家",version:7}]);
});
