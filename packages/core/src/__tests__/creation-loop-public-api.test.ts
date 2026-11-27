import { describe, expect, it } from "vitest";
import {
  buildCreationLoopPlan,
  prepareWritingPreflight,
  CreationFoundationAgent,
  CreationLoopService,
  createFoundationHandlers,
  createCreationLoopExecutors,
  createCyclePlanHandler,
  createChapterWriteHandler,
  materializeCreationFoundation,
  getModeSkill,
  type CharacterFoundationOutput,
  type CreationFoundationMaterializationInput,
  type CreationFoundationPort,
  type CreationFoundationRequest,
  type CreationLoopStartInput,
  type CreationLoopStepHandler,
  type FoundationGeneration,
  type FoundationRole,
  type OutlineFoundationOutput,
  type TitleSynopsisFoundationOutput,
  type WorldviewFoundationOutput,
} from "../index.js";

describe("creation loop package-root API", () => {
  it("exports the six-step runtime without deep imports", () => {
    const input = null as CreationLoopStartInput | null;
    const handler = null as CreationLoopStepHandler | null;
    const foundationPort = null as CreationFoundationPort | null;
    const foundationRequest = null as CreationFoundationRequest | null;
    const foundationGeneration = null as FoundationGeneration<WorldviewFoundationOutput> | null;
    const titleSynopsis = null as TitleSynopsisFoundationOutput | null;
    const outline = null as OutlineFoundationOutput | null;
    const character = null as CharacterFoundationOutput | null;
    const role = null as FoundationRole | null;
    const materialization = null as CreationFoundationMaterializationInput | null;

    expect(input).toBeNull();
    expect(handler).toBeNull();
    expect(foundationPort).toBeNull();
    expect(foundationRequest).toBeNull();
    expect(foundationGeneration).toBeNull();
    expect(titleSynopsis).toBeNull();
    expect(outline).toBeNull();
    expect(character).toBeNull();
    expect(role).toBeNull();
    expect(materialization).toBeNull();
    expect(buildCreationLoopPlan).toBeTypeOf("function");
    expect(prepareWritingPreflight({chapterNumber:1,sources:[{source:"style",reason:"author voice",excerpt:"Keep dialogue restrained."}]}).prompt).toContain("Keep dialogue restrained.");
    expect(CreationFoundationAgent).toBeTypeOf("function");
    expect(CreationLoopService).toBeTypeOf("function");
    expect(createFoundationHandlers).toBeTypeOf("function");
    expect(createCreationLoopExecutors).toBeTypeOf("function");
    expect(createCyclePlanHandler).toBeTypeOf("function");
    expect(createChapterWriteHandler).toBeTypeOf("function");
    expect(materializeCreationFoundation).toBeTypeOf("function");
    expect(getModeSkill("fanfic-policy")).toContain("E 模式：同人");
  });
});
