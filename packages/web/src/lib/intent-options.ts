import { marked, type Token, type Tokens } from "marked";
import type { IntentDraftMode } from "./workbench-chat";

export interface IntentOption {
  readonly label: string;
  readonly text: string;
  readonly mode?: IntentDraftMode;
}

function plainText(tokens: Token[] = []): string {
  return tokens.map(token => "tokens" in token && token.tokens ? plainText(token.tokens)
    : "text" in token ? token.text : token.raw).join("");
}

function modeFor(label: string): IntentDraftMode | undefined {
  label = label.replace(/^(?:[A-Ea-e][.、:：)）-]?\s*|[（(][A-Ea-e][）)]\s*)/, "");
  if (/^(同人|fanfic)/i.test(label)) return "fanfic";
  if (/^(续写|续作)/.test(label)) return "sequel";
  if (/^魔改/.test(label)) return "remold";
  if (/^(融合|混改)/.test(label)) return "mixed";
  if (/^原创/.test(label)) return "fresh";
  return undefined;
}

/** 从当前回复的选项列表读取名称与顺序；不从散文关键词拼出固定菜单。 */
export function intentOptions(reply: string): IntentOption[] {
  return optionsFromTokens(marked.lexer(reply));
}

function optionsFromTokens(tokens: Token[] = []): IntentOption[] {
  let introduction = "";
  for (const token of tokens) {
    if (token.type === "paragraph" || token.type === "heading" || token.type === "text") {
      introduction = plainText([token]);
    }
    if (token.type === "blockquote") {
      const nested = optionsFromTokens(token.tokens);
      if (nested.length) return nested;
    }
    if (token.type !== "list") continue;
    // 模式可能嵌在“1. 二创模式 / 2. 主角方向”等信息字段中，先找字段内部的真实选项。
    for (const item of token.items) {
      const nested = optionsFromTokens(item.tokens);
      if (nested.length) return nested;
    }
    const options: IntentOption[] = token.items.map((item: Tokens.ListItem) => {
      const text = plainText(marked.lexer(item.text)).trim();
      const label = text.replace(/^([A-Ea-e])[.、:：)）]\s*/, "$1 ").split(/[：:\n]|——/)[0].trim();
      return { label, text, mode: modeFor(label) };
    });
    const isChoice = options.every(option => option.mode)
      || /(?:选[择一哪项种个]|哪[一种个]|二选一|三选一|几选一|候选|备选|选项|可选方案|可选方向|可选[：:])/.test(introduction);
    if (isChoice && options.length >= 2 && options.every(option => option.label.length > 0 && option.label.length <= 40)) {
      return options;
    }
    introduction = "";
  }
  return [];
}
