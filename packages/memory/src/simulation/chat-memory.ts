/**
 * ChatMemory — manages the conversation history for SocialAgent.
 * Replaces CAMEL's ChatMemory.
 */
import type { EngineChatMessage as CoreMessage } from './message-types.js';

export interface ChatMemoryConfig {
  maxTokens: number;
  pruneToolCalls: boolean;
}

export class ChatMemory {
  private messages: CoreMessage[] = [];
  private config: ChatMemoryConfig;

  constructor(config: Partial<ChatMemoryConfig> = {}) {
    this.config = {
      maxTokens: config.maxTokens ?? 4000,
      pruneToolCalls: config.pruneToolCalls ?? true,
    };
  }

  addMessage(message: CoreMessage): void {
    this.messages.push(message);
    this.pruneIfNeeded();
  }

  addMessages(messages: CoreMessage[]): void {
    this.messages.push(...messages);
    this.pruneIfNeeded();
  }

  getContext(): CoreMessage[] {
    return [...this.messages];
  }

  clear(): void {
    this.messages = [];
  }

  /**
   * Estimate token count with CJK awareness (~1.5 CJK chars/token, ~4 ASCII chars/token).
   */
  estimateTokens(): number {
    const estimateText = (text: string): number => {
      let cjk = 0;
      for (let i = 0; i < text.length; i++) {
        if (text.charCodeAt(i) >= 0x2e80) cjk++;
      }
      const other = text.length - cjk;
      return Math.ceil(cjk / 1.5 + other / 4);
    };
    let total = 0;
    for (const msg of this.messages) {
      if (typeof msg.content === 'string') {
        total += estimateText(msg.content);
      } else if (Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (part.type === 'text') {
            total += estimateText((part as any).text);
          }
        }
      }
    }
    return total;
  }

  /**
   * Prune tool call messages from memory to keep context manageable.
   * Mirrors CAMEL's prune_tool_calls_from_memory behavior.
   */
  pruneToolCallsFromMemory(): void {
    if (!this.config.pruneToolCalls) return;

    this.messages = this.messages.filter((msg) => {
      if (msg.role === 'tool') return false;
      if (msg.role === 'assistant' && Array.isArray(msg.content)) {
        // Keep assistant messages that have text content, remove pure tool-call ones
        const hasText = msg.content.some((p: any) => p.type === 'text');
        return hasText;
      }
      return true;
    });
  }

  private pruneIfNeeded(): void {
    while (this.estimateTokens() > this.config.maxTokens && this.messages.length > 2) {
      // Remove the oldest non-system message
      const firstNonSystem = this.messages.findIndex((m) => m.role !== 'system');
      if (firstNonSystem >= 0) {
        this.messages.splice(firstNonSystem, 1);
      } else {
        break;
      }
    }
  }
}
