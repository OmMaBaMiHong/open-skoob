import { describe, it, expect } from "vitest";
import { DE_AI_RULES, VOCABULARY_REPLACEMENTS, getRulesByCategory, getRulesByLanguage, getRulesBySeverity, getVocabularyByTier, getVocabularyByLanguage } from "../rules.js";

describe("De-AI Rules", () => {
  describe("DE_AI_RULES", () => {
    it("should have at least 56 rules", () => {
      expect(DE_AI_RULES.length).toBeGreaterThanOrEqual(56);
    });

    it("should have unique IDs", () => {
      const ids = DE_AI_RULES.map((r) => r.id);
      const uniqueIds = new Set(ids);
      expect(uniqueIds.size).toBe(ids.length);
    });

    it("should have valid categories", () => {
      const validCategories = ["content", "language", "structure", "communication", "meta", "ai-fingerprint", "vocabulary"];
      for (const rule of DE_AI_RULES) {
        expect(validCategories).toContain(rule.category);
      }
    });

    it("should have valid severities", () => {
      const validSeverities = ["high", "medium", "low"];
      for (const rule of DE_AI_RULES) {
        expect(validSeverities).toContain(rule.severity);
      }
    });

    it("should have valid patterns", () => {
      for (const rule of DE_AI_RULES) {
        expect(rule.pattern).toBeInstanceOf(RegExp);
      }
    });
  });

  describe("VOCABULARY_REPLACEMENTS", () => {
    it("should have at least 50 entries", () => {
      expect(VOCABULARY_REPLACEMENTS.length).toBeGreaterThanOrEqual(50);
    });

    it("should have valid tiers", () => {
      for (const vocab of VOCABULARY_REPLACEMENTS) {
        expect([1, 2, 3]).toContain(vocab.tier);
      }
    });

    it("should have valid languages", () => {
      for (const vocab of VOCABULARY_REPLACEMENTS) {
        expect(["zh", "en"]).toContain(vocab.language);
      }
    });
  });

  describe("Helper functions", () => {
    it("getRulesByCategory should filter correctly", () => {
      const contentRules = getRulesByCategory("content");
      expect(contentRules.length).toBeGreaterThan(0);
      for (const rule of contentRules) {
        expect(rule.category).toBe("content");
      }
    });

    it("getRulesByLanguage should filter correctly", () => {
      const zhRules = getRulesByLanguage("zh");
      expect(zhRules.length).toBeGreaterThan(0);
      for (const rule of zhRules) {
        expect(rule.languages).toContain("zh");
      }
    });

    it("getRulesBySeverity should filter correctly", () => {
      const highRules = getRulesBySeverity("high");
      expect(highRules.length).toBeGreaterThan(0);
      for (const rule of highRules) {
        expect(rule.severity).toBe("high");
      }
    });

    it("getVocabularyByTier should filter correctly", () => {
      const tier1 = getVocabularyByTier(1);
      expect(tier1.length).toBeGreaterThan(0);
      for (const vocab of tier1) {
        expect(vocab.tier).toBe(1);
      }
    });

    it("getVocabularyByLanguage should filter correctly", () => {
      const zhVocab = getVocabularyByLanguage("zh");
      expect(zhVocab.length).toBeGreaterThan(0);
      for (const vocab of zhVocab) {
        expect(vocab.language).toBe("zh");
      }
    });
  });
});
