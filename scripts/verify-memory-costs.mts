/** Local deterministic workload: measures requests/estimated input, not billing or prose quality. */
import { availableContextInputTokens, fitOptionalContextEntries } from '../packages/memory/dist/context/index.js';
import { RoundMemory } from '../packages/memory/dist/simulation/round-memory.js';
import { estimateLLMMessagesTokens } from '../packages/core/dist/llm/provider.js';

const required = [{ role: 'system' as const, content: '你是小说角色林舟。只依据已知事实和当前任务行动。' },
  { role: 'user' as const, content: '本轮任务：回应城门关闭，讨论如何走水路。保留作者已确认的设定。' }];
const history = Array.from({ length: 1200 }, (_, index) => ({ source: `action:${index}`,
  excerpt: `第${index + 1}次行动：林舟和同伴讨论水路、粮草与通关证。${'这条记录保留人物发言和当时环境。'.repeat(12)}` })).reverse();
const assemble = (entries: ReadonlyArray<{ excerpt?: string }>) => required.map((message, index) => index === 1
  ? { ...message, content: [message.content, ...entries.map(entry => entry.excerpt)].join('\n\n') } : message);
const inputBudget = availableContextInputTokens({ contextWindowTokens: 32768, reservedOutputTokens: 4096 })!;
const fitted = fitOptionalContextEntries({ requiredEntries: [], optionalEntries: history,
  availableInputTokens: inputBudget, estimateTokens: entries => estimateLLMMessagesTokens(assemble(entries)) });
const fittedInput = estimateLLMMessagesTokens(assemble(fitted.entries));
if (fittedInput > inputBudget || !assemble(fitted.entries)[1].content.startsWith(required[1].content)) throw new Error('Budget/required input regression');

let previousSummaryCalls = 0;
const previous = new RoundMemory({ chat: async () => { previousSummaryCalls++; return '林舟走水路，城门仍关闭。'; } }, 60, 6);
const current = new RoundMemory(undefined, 60, 6);
for (let round = 0; round < 120; round++) {
  for (const memory of [previous, current]) {
    memory.startRound(round, 1 + Math.floor(round / 24), round % 24);
    memory.record('twitter', round, [{ agent_name: '林舟', action_type: 'CREATE_POST', action_args: { content: `第${round + 1}轮：城门关闭，走水路。` } }]);
    await memory.compactPreviousRound(round);
  }
}
if (!current.buildContext(119).includes('第120轮')) throw new Error('Latest action lost');
console.log(JSON.stringify({ scenario: 'synthetic-local-no-provider', modelRequestsMade: 0, billingMeasured: false,
  historyRecords: history.length, originalEstimatedInputTokens: estimateLLMMessagesTokens(assemble(history)),
  selectedEstimatedInputTokens: fittedInput, inputBudget, selectedHistoryRecords: fitted.includedOptional.length,
  originalHistoryRecordsRetained: history.length, summaryWorkloadRounds: 120,
  previousSummaryModelRequests: previousSummaryCalls, currentSummaryModelRequests: 0,
  note: 'Previous summarizer mocked; token estimates are not actual billed tokens. No quality equivalence claim.' }, null, 2));
