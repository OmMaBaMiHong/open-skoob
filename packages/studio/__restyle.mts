import { createLLMClient, chatCompletion } from "@skoob/core";
import { readUserModelConfig, resolveApiKey, queryStrict } from "@skoob/core/db";

const cfg = await readUserModelConfig("1");
const service = cfg.serviceKey ?? "";
const model = cfg.defaultModel ?? "";
const apiKey = service ? await resolveApiKey("1", service) : null;
if (!service || !model || !apiKey) throw new Error("属主凭证缺失");
const client = createLLMClient({ service, model, apiKey } as never);

const cards = await queryStrict<{ id: string; genre: string; core_conflict: string; protagonist: string; premise: string }>(
  "SELECT id, genre, core_conflict, protagonist, premise FROM tianmo_brainstorm_card WHERE batch_date = '2026-09-09'",
  [],
);
console.log("待重写:", cards.length);
if (cards.length === 0) process.exit(0);

const listing = cards.map((c, i) => `${i + 1}. id=${c.id}\n   题材：${c.genre}\n   冲突：${c.core_conflict}\n   主角：${c.protagonist}\n   前提：${c.premise}`).join("\n");
const res = await chatCompletion(client, model, [
  { role: "system", content: [
    "你是起点/番茄的金牌策划。给每张已有脑洞卡重写「书名」和「简介」，达到能直接挂书商场的成色：",
    "书名两种句式任选：a)「爆点词：身份/等级词，开局金手指」（例：觉醒：EX级法师，开局无限火力）；",
    "b)「极端时刻，超自然事件砸中我」（例：死刑当天，修仙者夺舍了我）。要有等级词/数字/反差，禁止文艺空洞。",
    "简介是一条钩子链（250-400字）：",
    "1) 第一行标签行：4-6 个【】标签用「+」连接（题材+金手指+风格）；",
    "2) 第一句=全书最强钩子（世界骤变或极端遭遇），零铺垫；",
    "3) 对比/反问造落差；4) 主角登场（身份+被低估）；",
    "5) 金手指用【】系统面板具体化（含具体数字/词条名），紧跟（）补规则；",
    "6) 爽点收尾：具象大场面+情绪对白或复仇清单排比；【】+（）+——+……+？！必须出现；每句都有新信息。",
    "内容必须与卡内要素（冲突/主角/前提）同一故事，完全虚构化。",
    "只返回严格 JSON：{\"cards\":[{\"id\":\"原id\",\"bookTitle\":\"新书名\",\"synopsis\":\"新简介\"}]}，数量与输入一致。",
  ].join("\n") },
  { role: "user", content: listing },
], { temperature: 0.85 });
const jsonMatch = res.content.match(/\{[\s\S]*\}/);
if (!jsonMatch) throw new Error("LLM 无 JSON");
const parsed = JSON.parse(jsonMatch[0]) as { cards: ReadonlyArray<{ id: string; bookTitle: string; synopsis: string }> };
for (const item of parsed.cards) {
  if (!item.bookTitle?.trim() || !item.synopsis?.trim()) continue;
  await queryStrict("UPDATE tianmo_brainstorm_card SET title = $2, synopsis = $3, full_plan = full_plan || $4::jsonb WHERE id = $1",
    [item.id, item.bookTitle.trim(), item.synopsis.trim(), JSON.stringify({ bookTitle: item.bookTitle.trim(), synopsis: item.synopsis.trim() })]);
}
console.log("重写完成:", parsed.cards.length);
process.exit(0);
