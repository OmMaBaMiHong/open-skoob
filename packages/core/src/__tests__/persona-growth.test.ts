import { assessPersonaEvolution, personaAssessmentBasis } from "@skoob/engine-contracts";
import { describe, expect, it } from "vitest";
import { mergePersonaWorkAssessment, personaEvidenceHash, projectPersonaWorkEvidence } from "../agent-memory/persona-growth.js";

const work = {
  runId: "original-run", occurredAt: "2026-11-21T07:00:00.000Z",
  checkpoint: { messages: [{ role: "assistant", content: [{ type: "text", text: "已对照稿件" }] }] },
  appliedInputs: [{ messageId: "original-input" }],
  successfulTools: [{ slug: "read-1", tool: "read_attachment", receipt: { revision: 1 } }],
};

describe("Pi growth from original successful work", () => {
  it("uses only applied input and real completed output, never a status or tool name alone", () => {
    expect(projectPersonaWorkEvidence({ ...work, appliedInputs: [] })).toEqual([]);
    expect(projectPersonaWorkEvidence({ ...work, checkpoint: { status: "succeeded" } })).toEqual([]);
    const evidence = projectPersonaWorkEvidence({ ...work, successfulTools: [
      { slug: "read-empty", tool: "read_attachment", receipt: null },
      { slug: "plan-name-only", tool: "assign_expert_task", receipt: { success: true } },
    ] });
    expect(evidence.map(item => item.capability)).toEqual(["task"]);
  });

  it("records actual context and user feedback while preserving a stable evidence ID across retries", () => {
    const evidence = projectPersonaWorkEvidence({ ...work, checkpoint: {
      messages: [...work.checkpoint.messages, { role: "user", content: "请依据第二版" }, { role: "assistant", content: "已对照第二版" }],
      question: { state: "answered", questionId: "original-question", answerMessageId: "original-input" },
    } });
    expect(evidence.map(item => item.capability)).toEqual(["task", "context", "adaptation", "retrieval"]);
    const profile = { name: "原编剧", persona: "仔细" };
    const incoming = { workEvidence: evidence, checks: evidence.map(item => item.capability), methodVersions: {},
      basis: personaAssessmentBasis(profile), assessedAt: work.occurredAt, evidenceRef: "before-merge" };
    const assessment = mergePersonaWorkAssessment(profile, incoming);
    expect(assessPersonaEvolution(profile, { assessment }).stage).toBe(2);
    expect(mergePersonaWorkAssessment({ ...profile, capabilityAssessment: assessment }, incoming)).toEqual(assessment);
    expect(personaEvidenceHash({ question: 1, answer: 2 })).toBe(personaEvidenceHash({ answer: 2, question: 1 }));
  });

  it("counts a completed expert assignment and its adopted input, while pending work supplies neither", () => {
    const assignment = { slug: "assign", tool: "assign_expert_task", receipt: { details: { taskId: "t1", inputTaskIds: ["t0"] } } };
    const evaluate = (state: string) => projectPersonaWorkEvidence({ ...work, successfulTools: [assignment], checkpoint: {
      ...work.checkpoint, externalTasks: [{ kind: "expert_team", externalId: "t1", state }],
    } }).map(item => item.capability);
    expect(evaluate("pending")).toEqual(["task"]);
    expect(evaluate("succeeded")).toEqual(["task", "planning", "strategy"]);
  });
});
