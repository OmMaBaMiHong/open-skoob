import { chatCompletion, type LLMClient } from "../llm/provider.js";
import type { TranslationGlossaryTerm, TranslationModelPort, TranslationSegment } from "./types.js";
import { tryParseModelJson } from "../utils/model-json.js";

export function createLLMTranslationModel(input: {
  readonly client: LLMClient;
  readonly model: string;
  readonly maxTokens?: number;
}): TranslationModelPort {
  return {
    async translateSegments(request) {
      const response = await chatCompletion(input.client, input.model, [
        {
          role: "system",
          content: [
            "You are Skoob Translation Agent.",
            "Translate faithfully between the requested languages.",
            "Preserve paragraph order, scene meaning, names, tone, and terminology.",
            "Do not summarize. Do not add commentary outside JSON.",
            "Return JSON only: {\"segments\":[{\"index\":1,\"target\":\"...\",\"notes\":\"optional\"}],\"glossary\":[{\"source\":\"...\",\"target\":\"...\",\"note\":\"optional\"}]}",
          ].join("\n"),
        },
        {
          role: "user",
          content: JSON.stringify({
            sourceLanguage: request.sourceLanguage,
            targetLanguage: request.targetLanguage,
            chapterTitle: request.chapterTitle,
            glossary: request.glossary,
            segments: request.segments.map((segment) => ({
              index: segment.index,
              source: segment.source,
            })),
          }, null, 2),
        },
      ], { temperature: 0.2, ...(input.maxTokens === undefined ? {} : { maxTokens: input.maxTokens }) });
      const parsed = parseJsonObject(response.content);
      return {
        segments: parseTranslatedSegments(parsed.segments, request.segments),
        glossary: parseGlossary(parsed.glossary),
      };
    },
    async reviewChapter(request) {
      const response = await chatCompletion(input.client, input.model, [
        {
          role: "system",
          content: [
            "You are Skoob Translation Review Agent.",
            "Check fidelity, omissions, terminology, pronouns, names, and target-language readability.",
            "Return JSON only: {\"passed\":true,\"summary\":\"...\",\"issues\":[\"...\"]}.",
          ].join("\n"),
        },
        {
          role: "user",
          content: JSON.stringify({
            sourceLanguage: request.sourceLanguage,
            targetLanguage: request.targetLanguage,
            chapterTitle: request.chapterTitle,
            glossary: request.glossary,
            segments: request.segments.map((segment) => ({
              index: segment.index,
              source: segment.source,
              target: segment.target ?? "",
            })),
          }, null, 2),
        },
      ], { temperature: 0.1 });
      const parsed = parseJsonObject(response.content);
      return {
        passed: parsed.passed === true,
        summary: typeof parsed.summary === "string" ? parsed.summary : "Translation review completed.",
        issues: Array.isArray(parsed.issues) ? parsed.issues.filter((issue): issue is string => typeof issue === "string") : [],
      };
    },
  };
}

function parseTranslatedSegments(value: unknown, sourceSegments: ReadonlyArray<TranslationSegment>): ReadonlyArray<{
  readonly index: number;
  readonly target: string;
  readonly notes?: string;
}> {
  if (!Array.isArray(value)) {
    throw new Error("Translation model did not return a segments array.");
  }
  const sourceIndex = new Set(sourceSegments.map((segment) => segment.index));
  const parsed = value.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const record = item as Record<string, unknown>;
    const index = Number(record.index);
    const target = typeof record.target === "string" ? record.target.trim() : "";
    if (!Number.isInteger(index) || !sourceIndex.has(index) || !target) return [];
    return [{
      index,
      target,
      ...(typeof record.notes === "string" && record.notes.trim() ? { notes: record.notes.trim() } : {}),
    }];
  });
  if (parsed.length === 0) throw new Error("Translation model returned no usable translated segments.");
  return parsed;
}

function parseGlossary(value: unknown): ReadonlyArray<TranslationGlossaryTerm> {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const record = item as Record<string, unknown>;
    const source = typeof record.source === "string" ? record.source.trim() : "";
    const target = typeof record.target === "string" ? record.target.trim() : "";
    if (!source || !target) return [];
    return [{
      source,
      target,
      ...(typeof record.note === "string" && record.note.trim() ? { note: record.note.trim() } : {}),
    }];
  });
}

function parseJsonObject(raw: string): Record<string, unknown> {
  // 统一的模型 JSON 解析（思考块/围栏/前后说明/窄修复）；下面的首尾大括号截取保留为兜底。
  const unified = tryParseModelJson(raw);
  if (unified && typeof unified === "object" && !Array.isArray(unified)) return unified as Record<string, unknown>;
  const trimmed = stripFence(raw.trim());
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start >= 0 && end > start) {
    const parsed = JSON.parse(trimmed.slice(start, end + 1)) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  }
  throw new Error("Translation model did not return a JSON object.");
}

function stripFence(raw: string): string {
  const match = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(raw);
  return match ? match[1]!.trim() : raw;
}
