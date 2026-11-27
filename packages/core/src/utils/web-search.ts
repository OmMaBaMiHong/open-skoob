/** Host research contracts shared by Core agents and Studio's configured transport. */

export interface SearchResult {
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
}

export interface WebResearchSearchReceipt {
  readonly provider: string;
  readonly requests: number;
  readonly authMode?: string;
  readonly usage?: {
    readonly inputTokens?: number;
    readonly outputTokens?: number;
    readonly totalTokens?: number;
    readonly searchRequests?: number;
  };
}

export interface WebResearchPage {
  readonly content: string;
  readonly requests: number;
}

/** Host-provided configured transport for optional external research. */
export interface WebResearchPort {
  search(query: string, maxResults: number, signal?: AbortSignal): Promise<{
    readonly sources: ReadonlyArray<SearchResult>;
    readonly receipt: WebResearchSearchReceipt;
  }>;
  read(url: string, maxChars: number, signal?: AbortSignal): Promise<WebResearchPage>;
}
