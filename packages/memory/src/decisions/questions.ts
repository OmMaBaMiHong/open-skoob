import type { DecisionQuestion } from "./port.js";

/**
 * 命题库——移植自 Jev-Mem memory/jev_questions.py，场景化改写为小说写作域。
 * 约定与原版一致：每条命题独立（多标签、非 softmax）；类型/关系分永不单方面决定写删，
 * 只作判定输入。命题文案是业务口径，改动需走验收。
 */

/** 事实冲突组（state：incoming_fact / existing_fact）。 */
export function factConflictQuestions(): readonly DecisionQuestion[] {
  return [
    {
      id: "redundant",
      instructions: "判断 incoming_fact 是否与 existing_fact 重复陈述同一事实，且没有新增可记录的细节或时间更新。",
      trueCriteria: "两条是同一事实的重复或换词复述，没有新细节、修正或时间性更新。",
      falseCriteria: "两条提供了不同细节、描述不同事件，或包含有意义的更新。",
    },
    {
      id: "contradiction",
      instructions: "判断 incoming_fact 与 existing_fact 是否对同一主题在同一时间点断言了无法同时成立的内容。",
      trueCriteria: "在所述时间与语境下，两条陈述不可能同时为真。",
      falseCriteria: "两条可以同时为真、存在不确定性，或差异可以由时间推移解释。",
    },
    {
      id: "obsolete",
      instructions: "判断 incoming_fact 是否明确取代了 existing_fact 此前有效的内容（是更新，而不是并列的另一件事）。",
      trueCriteria: "这是对旧事实的显式更新；对「当前状态」类问题应以新事实为准。",
      falseCriteria: "没有显式取代关系；仅时间更近或属于另一件独立事件，不足以取代。",
    },
  ];
}

/** 召回停止组（state：query / evidence）。 */
export function recallStoppingQuestions(): readonly DecisionQuestion[] {
  return [
    {
      id: "evidence_sufficient",
      instructions: "判断 evidence 是否对回答 query 所需的每个事实部分都提供了支持。",
      trueCriteria: "仅凭这些记忆就能给出有依据的回答，不需要编造缺失的事实。",
      falseCriteria: "仍有必需的事实或推理环节没有依据；仅主题相关不算支持。",
    },
    {
      id: "continue_useful",
      instructions: "给定 query 与 evidence，再检索一轮是否可能填补某个具体缺口或化解某处矛盾。",
      trueCriteria: "存在一个明确的缺失事实或矛盾，更多检索可能补上。",
      falseCriteria: "没有明确的检索需求了，或更多记忆不太可能有帮助。",
    },
    {
      id: "missing_evidence",
      instructions: "判断 query 所需的至少一个事实是否在 evidence 中缺失。",
      trueCriteria: "缺少某个必需的细节、时间、身份、数量或关联事实。",
      falseCriteria: "所有必需的事实都已在这批证据里有明确支持。",
    },
    {
      id: "contradiction",
      instructions: "判断 evidence 内是否存在与 query 相关、且所给时间或语境无法调和的相互冲突的陈述。",
      trueCriteria: "冲突仍会影响正确答案是什么。",
      falseCriteria: "各陈述一致，或差异可由时间更新解释，或不影响回答。",
    },
  ];
}
