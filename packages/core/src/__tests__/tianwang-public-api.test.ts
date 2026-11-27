import { describe, expect, it } from "vitest";
import {
  runDeconstruction,
  TianwangDeconstructionAgent,
  TianwangDeconstructionResultSchema,
  TianwangDeconstructor,
  TianwangDomainAssetTypeSchema,
  TianwangNovelSkillTools,
  UnifiedBookSkillSchema,
  buildSourceLocator,
  setSourceReferencePort,
  TianwangSkillPublisher,
  TianwangSourceSchema,
  createGutendexSourceProvider,
  planTianwangNovelReference,
  type TianwangAnalyzer,
  type TianwangDeconstructionResult,
  type TianwangWorkflowAgentFactory,
} from "../index.js";

describe("Tianwang package-root API", () => {
  it("exports deconstruction, distillation, validation, and template contracts", () => {
    const analyzer = null as TianwangAnalyzer | null;
    const result = null as TianwangDeconstructionResult | null;
    const factory = null as TianwangWorkflowAgentFactory | null;

    expect(analyzer).toBeNull();
    expect(result).toBeNull();
    expect(factory).toBeNull();
    expect(TianwangDeconstructor).toBeTypeOf("function");
    expect(TianwangDeconstructionAgent).toBeTypeOf("function");
    expect(TianwangSkillPublisher).toBeTypeOf("function");
    expect(TianwangNovelSkillTools).toBeTypeOf("function");
    // 书的索引目录（只存链接）与写书取母本素材的端口。
    expect(buildSourceLocator).toBeTypeOf("function");
    expect(setSourceReferencePort).toBeTypeOf("function");
    expect(createGutendexSourceProvider).toBeTypeOf("function");
    expect(planTianwangNovelReference).toBeTypeOf("function");
    // 拆书编排换成七师流水线之后，公开面上的入口是 runDeconstruction，
    // 不再是"建步骤计划 + 造执行器"那一套。
    expect(runDeconstruction).toBeTypeOf("function");
    expect(TianwangSourceSchema.safeParse({}).success).toBe(false);
    expect(TianwangDeconstructionResultSchema.safeParse({}).success).toBe(false);
    expect(UnifiedBookSkillSchema.safeParse({}).success).toBe(false);
    expect(TianwangDomainAssetTypeSchema.parse("记忆交换机制")).toBe("记忆交换机制");
    expect(TianwangDomainAssetTypeSchema.safeParse("").success).toBe(false);
  });
});
