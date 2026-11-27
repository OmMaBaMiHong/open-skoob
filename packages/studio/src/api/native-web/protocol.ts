/** Private JSON-lines protocol for native tools; no model loop or listening port. */
export const MAX_NATIVE_WEB_REQUESTS = 128;
export interface NativeWebRequest {
  operation: "search" | "read";
  value: string;
  count?: number;
  provider: string;
  apiKey?: string;
}
export interface NativeWebResult {
  content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
  details: Record<string, unknown>;
  requests: number;
}
export interface WebHttpRequest {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}
export interface WebHttpResponse {
  url: string;
  status: number;
  headers: Record<string, string>;
  cookies?: string[];
  body: string;
}
export type WebHostMessage =
  | { type: "start"; version: 1; id: string; directory: string; request: NativeWebRequest }
  | { type: "cancel" }
  | { type: "http_result"; requestId: string; response?: WebHttpResponse; error?: string };
export type WebRunnerMessage = (
  | { type: "http"; requestId: string; request: WebHttpRequest }
  | { type: "http_cancel"; requestId: string }
  | { type: "result"; result: NativeWebResult }
  | { type: "error"; error: string }
) & { version: 1; id: string };
