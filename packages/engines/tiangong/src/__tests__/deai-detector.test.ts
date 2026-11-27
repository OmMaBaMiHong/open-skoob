import { describe, it, expect } from "vitest";
import { detectDeAi, quickDetect } from "../detector.js";

describe("De-AI Detector", () => {
  describe("detectDeAi", () => {
    it("should detect significance inflation", () => {
      const text = "这是一个具有重大历史意义的时刻，这是一个里程碑式的突破。";
      const result = detectDeAi(text, { language: "zh" });
      expect(result.issues.length).toBeGreaterThan(0);
      expect(result.issues.some((i) => i.name === "significance-inflation")).toBe(true);
    });

    it("should detect promotional language", () => {
      const text = "这是一个令人惊叹的故事，美轮美奂的场景让人震撼。";
      const result = detectDeAi(text, { language: "zh" });
      expect(result.issues.some((i) => i.name === "promotional-language")).toBe(true);
    });

    it("should detect template phrases", () => {
      const text = "在某种程度上，这个问题值得深入研究。从某种意义上说，这是不可否认的。";
      const result = detectDeAi(text, { language: "zh" });
      expect(result.issues.some((i) => i.name === "template-phrases")).toBe(true);
    });

    it("should detect chatbot artifacts", () => {
      const text = "希望这对你有帮助。如果你有任何问题，请随时告诉我。";
      const result = detectDeAi(text, { language: "zh" });
      expect(result.issues.some((i) => i.name === "chatbot-artifacts")).toBe(true);
    });

    it("should detect let constructions", () => {
      const text = "让我们来看看这个问题。让我们一起分析一下。";
      const result = detectDeAi(text, { language: "zh" });
      expect(result.issues.some((i) => i.name === "let-constructions")).toBe(true);
    });

    it("should detect transition phrases", () => {
      const text = "首先，我们需要分析问题。其次，我们需要制定方案。最后，我们需要总结成果。";
      const result = detectDeAi(text, { language: "zh" });
      expect(result.issues.some((i) => i.name === "transition-phrases")).toBe(true);
    });

    it("should detect vocabulary replacements", () => {
      const text = "我们需要深入探讨这个问题，全面分析各种因素，系统研究相关案例。";
      const result = detectDeAi(text, { language: "zh" });
      expect(result.vocabularyIssues.length).toBeGreaterThan(0);
    });

    it("should give high score for clean text", () => {
      const text = "他推开门，看见她坐在窗边。阳光透过玻璃，洒在她的发梢上。她抬起头，嘴角微微上扬。";
      const result = detectDeAi(text, { language: "zh" });
      expect(result.score).toBeGreaterThan(70);
      expect(result.passed).toBe(true);
    });

    it("should give low score for AI-heavy text", () => {
      const text = "这是一个具有重大历史意义的时刻。在某种程度上，我们需要深入探讨这个问题。首先，让我们来分析一下。其次，我们需要全面研究。最后，值得注意是，希望这对你有帮助。";
      const result = detectDeAi(text, { language: "zh" });
      expect(result.score).toBeLessThan(70);
      expect(result.passed).toBe(false);
    });

    it("should return correct summary", () => {
      const text = "这是一个具有重大历史意义的时刻。希望这对你有帮助。";
      const result = detectDeAi(text, { language: "zh" });
      expect(result.summary.totalIssues).toBeGreaterThan(0);
      expect(result.summary.highSeverity).toBeGreaterThan(0);
    });
  });

  describe("quickDetect", () => {
    it("should return true for clean text", () => {
      const text = "他推开门，看见她坐在窗边。阳光透过玻璃，洒在她的发梢上。";
      expect(quickDetect(text)).toBe(true);
    });

    it("should return false for AI-heavy text", () => {
      const text = "这是一个具有重大历史意义的时刻。在某种程度上，我们需要深入探讨这个问题。";
      expect(quickDetect(text)).toBe(false);
    });

    it("should respect threshold", () => {
      const cleanText = "他推开门，看见她坐在窗边。阳光透过玻璃，洒在她的发梢上。";
      const aiText = "这是一个具有重大历史意义的时刻。在某种程度上，我们需要深入探讨这个问题。首先，让我们来分析一下。";
      expect(quickDetect(cleanText, 80)).toBe(true);
      expect(quickDetect(aiText, 80)).toBe(false);
    });
  });

  describe("English detection", () => {
    it("should detect English AI patterns", () => {
      const text = "This is a groundbreaking and revolutionary development. Let's explore this further. I hope this helps.";
      const result = detectDeAi(text, { language: "en" });
      expect(result.issues.length).toBeGreaterThan(0);
    });

    it("should give high score for clean English text", () => {
      const text = "He opened the door. She sat by the window. Sunlight filtered through the glass, catching the strands of her hair.";
      const result = detectDeAi(text, { language: "en" });
      expect(result.score).toBeGreaterThan(70);
    });
  });
});
