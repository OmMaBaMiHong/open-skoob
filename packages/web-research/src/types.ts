export const WEB_SEARCH_PROVIDERS = [
  "public", "duckduckgo", "startpage", "google", "ecosia", "mojeek",
  "brave", "tavily", "exa", "jina", "kagi", "firecrawl", "parallel",
  "zai", "kimi", "tinyfish", "synthetic", "ollama", "searxng",
] as const;

export type WebSearchProvider = (typeof WEB_SEARCH_PROVIDERS)[number];

export interface WebSearchSource {
  title: string;
  url: string;
  snippet?: string;
  publishedDate?: string;
  ageSeconds?: number;
  author?: string;
}

export interface WebSearchResponse {
  provider: WebSearchProvider;
  answer?: string;
  sources: WebSearchSource[];
  citations?: Array<{ url: string; title: string; citedText?: string }>;
  searchQueries?: string[];
  relatedQuestions?: string[];
  usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number; searchRequests?: number };
  model?: string;
  requestId?: string;
  authMode?: string;
  constraintNotes?: string[];
}

export type WebFetch = (input: Parameters<typeof fetch>[0], init?: RequestInit) => Promise<Response>;

export interface BrowserSearchRequest {
  provider: "google" | "ecosia" | "mojeek";
  url: string;
  homeUrl: string;
}

export interface BrowserSearchPage {
  html: string;
  status: number;
  url: string;
}

export interface WebResearchPorts {
  fetch: WebFetch;
  signal: AbortSignal;
  apiKey?: string;
  credentialProvider?: string;
  searxngEndpoint?: string;
  firecrawlEndpoint?: string;
  renderSearchPage?: (request: BrowserSearchRequest, signal: AbortSignal) => Promise<BrowserSearchPage>;
}

export interface WebReadResult {
  content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
  details: Record<string, unknown>;
}

export class WebResearchError extends Error {
  constructor(message: string, readonly provider?: string, readonly status?: number) {
    super(message);
    this.name = "WebResearchError";
  }
}
