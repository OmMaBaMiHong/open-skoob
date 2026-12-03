import { afterEach, expect, it, vi } from "vitest";
import { bookRole, GeneralAgentError, GeneralAgentStore, runWithBotBooks, SkillLoader, SoulBookBindings, type DatabasePool, type GeneralRunLease } from "@skoob/core/db";
import { PiSoulRuntime } from "./pi-soul.js";

vi.mock("@skoob/core/db", async (importOriginal) => ({
  ...await importOriginal<typeof import("@skoob/core/db")>(),
  bookRole: vi.fn(async () => "owner"),
}));

afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });

function runtime() {
  const pool = {} as DatabasePool;
  return new PiSoulRuntime(pool, "/unused", new GeneralAgentStore(pool), new SkillLoader(pool), () => {});
}

const subject = { namespace: "agent", uid: "original-agent" } as const;

it("intersects related books with the execution scope before asking the original book service", async () => {
  vi.spyOn(SoulBookBindings.prototype, "list").mockResolvedValue(["allowed-book", "historical-book"]);
  await expect(runWithBotBooks(["allowed-book"], () => runtime().allowedBooks("8", subject))).resolves.toEqual(["allowed-book"]);
  expect(bookRole).toHaveBeenCalledExactlyOnceWith("allowed-book", "8");
});

it("preserves unbinding when the personal binding projection is unavailable", async () => {
  const query = vi.fn()
    .mockResolvedValueOnce({ rows: [{ id: 1, owner_user_id: "8" }] })
    .mockResolvedValueOnce({ rows: [{ book_id: "old-book" }] })
    .mockRejectedValueOnce(new Error("binding store unavailable"));
  const bindings = new SoulBookBindings({ query } as unknown as DatabasePool);
  await expect(bindings.list(subject, "8")).rejects.toThrow("binding store unavailable");
});

it("never sends a frozen book prompt to Pi after the original binding was removed", async () => {
  vi.spyOn(SoulBookBindings.prototype, "list").mockResolvedValue([]);
  const lease = { ownerId: "8", checkpoint: { soulAssembly: { subject, contextRef: { kind: "book", bookId: "old-book" } } } } as GeneralRunLease;
  const act = vi.fn(async () => {});
  await expect(runtime().inScope(lease, act)).rejects.toMatchObject({ code: "SOUL_BOOK_NOT_BOUND" });
  expect(act).not.toHaveBeenCalled();
});

it("pins available Bot methods and leaves unresolved automatic methods out of the handoff", async () => {
  const pi=runtime();
  vi.spyOn(pi.engine,"read").mockResolvedValue({id:"bot",subject,configuration:{identity:{profile:{skillAssetIds:["41","42"]}}}} as never);
  vi.spyOn(pi.engine,"context").mockResolvedValue({silent:false,experienceRevisions:[],
    state:{id:"bot",subject,sequenceId:"seq",sequenceVersion:1,stage:4,configuration:{sequence:{stages:[]}}},
    persona:{name:"专家",systemPrompt:"方法"}} as never);
  vi.spyOn(SkillLoader.prototype,"describe").mockImplementation(async (_owner,id)=>{
    if(id==="41") throw new GeneralAgentError("SKILL_NOT_FOUND","技能不可用",404);
    return {version:2,manifest:{id:"goutoujunshi"}} as never;
  });
  const send=vi.spyOn(GeneralAgentStore.prototype,"submitMessage").mockResolvedValue({runId:"run"} as never);
  await pi.submit("8",{sessionId:"session",messageId:"input",parts:[{type:"text",text:"写书"}],
    model:{service:"local",model:"text"},capabilityRefs:[{kind:"soul-bot",id:"bot"}],
    creationStrategy:"fast",selectedSkillAssetIds:[],selectedAgentAssetIds:[]});
  expect(send).toHaveBeenCalledWith("8",expect.objectContaining({selectedSkillAssetIds:["42"],selectedSkillVersions:{"42":2}}),expect.anything());
});

it("omits the old unscoped dream when replaying a pre-upgrade personal checkpoint", () => {
  const lease = { ownerId: "8", checkpoint: { soulAssembly: { subject, name: "actor",
    systemPrompt: "original identity\n活体记忆巩固摘要（增量沉淀，不覆盖原著正史）：\nprivate old book" } } } as GeneralRunLease;
  expect(runtime().persona(lease)?.systemPrompt).toBe("original identity");
});
