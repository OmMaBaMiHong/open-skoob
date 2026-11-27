import { describe, expect, it } from "vitest";
import { SessionKindSchema } from "../interaction/session.js";
import { RequestedIntentSchema, ActionPayloadSchema, normalizeActionPayload } from "../interaction/action-envelope.js";

describe("phase-2b envelope extensions", () => {
  it("accepts the new session kind", () => {
    expect(SessionKindSchema.parse("interactive-film-authoring")).toBe("interactive-film-authoring");
  });
  it("accepts the confirm-class intents", () => {
    for (const i of ["draft_structure", "connect_choice", "remove_node"]) {
      expect(RequestedIntentSchema.parse(i)).toBe(i);
    }
  });
  it("accepts draftStructure payload", () => {
    const p = ActionPayloadSchema.parse({ draftStructure: { projectId: "p", instruction: "建一个三幕宫斗骨架" } });
    expect(p.draftStructure?.projectId).toBe("p");
  });
  it("accepts connectChoice + removeNode payloads", () => {
    expect(ActionPayloadSchema.parse({ connectChoice: { projectId: "p", node: { id: "s", type: "branch", choices: [] } } }).connectChoice?.projectId).toBe("p");
    expect(ActionPayloadSchema.parse({ removeNode: { projectId: "p", nodeId: "n1" } }).removeNode?.nodeId).toBe("n1");
  });
  it("preserves workbench proposal choices while ignoring unknown top-level fields", () => {
    const choices = { intentDraftMode: "remold", intentInheritScope: "full", intentOption: "魔改（B 魔改模式）" };
    const payload = normalizeActionPayload({ ...choices, futureWorkbenchField: true, writeCycle: { chapters: 3 } });
    expect(payload).toEqual({ ...choices, writeCycle: { chapters: 3 } });
  });
  it("still rejects malformed known keys", () => {
    expect(() => normalizeActionPayload({ writeCycle: { chapters: 99 } })).toThrow();
    expect(() => normalizeActionPayload({ createBook: "not-an-object" })).toThrow();
  });
  it("treats empty input as no payload", () => {
    expect(normalizeActionPayload(undefined)).toBeUndefined();
    expect(normalizeActionPayload("")).toBeUndefined();
  });
});
