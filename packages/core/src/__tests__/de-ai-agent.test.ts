import { describe, it, expect, beforeEach } from "vitest";
import { DeAiAgent, createDeAiAgent } from "../agents/de-ai-agent.js";
import type { AgentContext } from "../agents/base.js";

describe("DeAiAgent", () => {
  let agent: DeAiAgent;

  beforeEach(() => {
    const ctx: AgentContext = {
      client: { provider: "openai", apiKey: "test" } as any,
      model: "gpt-4o",
      projectRoot: "/tmp/test",
    };
    agent = createDeAiAgent(ctx);
  });

  describe("name", () => {
    it("should have correct name", () => {
      expect(agent.name).toBe("de-ai");
    });
  });

  describe("detect", () => {
    it("should detect AI patterns in Chinese text", () => {
      const input = {
        content: "这是一个具有重大历史意义的时刻。希望这对你有帮助。",
        language: "zh" as const,
      };
      const output = agent.detect(input);
      expect(output.result.issues.length).toBeGreaterThan(0);
      expect(output.report.score).toBeLessThan(100);
    });

    it("should pass clean text", () => {
      const input = {
        content: "他推开门，看见她坐在窗边。阳光透过玻璃，洒在她的发梢上。",
        language: "zh" as const,
      };
      const output = agent.detect(input);
      expect(output.result.passed).toBe(true);
      expect(output.report.score).toBeGreaterThan(70);
    });

    it("should generate report with recommendations", () => {
      const input = {
        content: "这是一个具有重大历史意义的时刻。",
        language: "zh" as const,
      };
      const output = agent.detect(input);
      expect(output.report.recommendations.length).toBeGreaterThan(0);
      expect(output.report.summary).toBeDefined();
    });
  });

  describe("quickDetect", () => {
    it("should return true for clean text", () => {
      const text = "他推开门，看见她坐在窗边。阳光透过玻璃，洒在她的发梢上。";
      expect(agent.quickDetect(text)).toBe(true);
    });

    it("should return false for AI-heavy text", () => {
      const text = "这是一个具有重大历史意义的时刻。在某种程度上，我们需要深入探讨这个问题。";
      expect(agent.quickDetect(text)).toBe(false);
    });
  });

  describe("checkStyleConsistency", () => {
    it("should calculate match score", () => {
      const input = {
        content: "他推开门，看见她坐在窗边。阳光透过玻璃，洒在她的发梢上。",
        referenceText: "他推开门，看见她坐在窗边。阳光透过玻璃，洒在她的发梢上。她抬起头，嘴角微微上扬。",
        language: "zh" as const,
      };
      const output = agent.checkStyleConsistency(input);
      expect(output.matchScore).toBeGreaterThan(0);
      expect(output.matchScore).toBeLessThanOrEqual(100);
      expect(output.details.sentenceLength).toBeDefined();
      expect(output.details.paragraphLength).toBeDefined();
      expect(output.details.vocabulary).toBeDefined();
    });

    it("should provide suggestions for mismatches", () => {
      const input = {
        content: "这是一个非常长的句子，它包含了很多很多的词语，让人读起来感觉非常累赘和冗长。",
        referenceText: "他推开门。她坐在窗边。阳光洒在发梢上。",
        language: "zh" as const,
      };
      const output = agent.checkStyleConsistency(input);
      expect(output.suggestions.length).toBeGreaterThan(0);
    });
  });
});
