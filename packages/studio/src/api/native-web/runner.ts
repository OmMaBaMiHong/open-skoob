import pLimit from "p-limit";
import {
  readWeb,
  renderNativeSearchPage,
  renderSearchResult,
  searchWeb,
  WEB_SEARCH_PROVIDERS,
  WebResearchError,
} from "@skoob/web-research";
import type { BrowserSearchRequest, BrowserSearchPage } from "@skoob/web-research";
import { fetchNativeWeb, validateNativeWebUrl } from "./network.js";
import { MAX_NATIVE_WEB_REQUESTS } from "./protocol.js";
import type { NativeWebRequest, NativeWebResult, WebHttpRequest, WebHttpResponse } from "./protocol.js";

const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;

export type NativeBrowserRenderer = (request: BrowserSearchRequest, fetchHost: typeof globalThis.fetch, signal: AbortSignal) => Promise<BrowserSearchPage>;

function raceAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let onAbort!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason ?? new DOMException("The operation was aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([operation, aborted]).finally(() => signal.removeEventListener("abort", onAbort));
}

/** Run web research in-process while routing every outbound request through the host network guard. */
export async function runNativeWeb(
  request: NativeWebRequest,
  signal?: AbortSignal,
  transport: (request: WebHttpRequest, signal: AbortSignal) => Promise<WebHttpResponse> = fetchNativeWeb,
  browserRenderer: NativeBrowserRenderer = renderNativeSearchPage,
): Promise<NativeWebResult> {
  const startedAt = Date.now();
  signal?.throwIfAborted();
  if (request.operation === "read" && !/^https?:\/\//i.test(request.value)) {
    throw new Error("Only HTTP(S) URL reads are supported");
  }
  if (!(WEB_SEARCH_PROVIDERS as readonly string[]).includes(request.provider)) {
    throw new Error("Unsupported native search provider; model search requires billing integration");
  }
  if (request.operation === "read") await validateNativeWebUrl(request.value, signal);

  const controller = new AbortController();
  const budgetSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(75_000), ...(signal ? [signal] : [])]);
  const transfer = pLimit(6);
  const active = new Map<number, AbortController>();
  const jobs = new Set<Promise<unknown>>();
  let requests = 0;
  let responseBytes = 0;

  const hostFetch: typeof globalThis.fetch = async (input, init) => {
    budgetSignal.throwIfAborted();
    const request = new Request(input, init);
    const requestSignal = AbortSignal.any([budgetSignal, request.signal]);
    requestSignal.throwIfAborted();
    const body = Buffer.from(await request.arrayBuffer());
    if (body.length > 1024 * 1024) throw new Error("Native web request too large");
    const requestId = ++requests;
    if (requestId > MAX_NATIVE_WEB_REQUESTS) {
      controller.abort(new Error("Native web request budget exceeded"));
      budgetSignal.throwIfAborted();
    }
    const call = new AbortController();
    active.set(requestId, call);
    const task = transfer(async () => {
      requestSignal.throwIfAborted();
      const response = await transport({
        url: request.url,
        method: request.method,
        headers: Object.fromEntries(request.headers),
        ...(body.byteLength ? { body: body.toString("base64") } : {}),
      }, AbortSignal.any([requestSignal, call.signal]));
      requestSignal.throwIfAborted();
      responseBytes += Buffer.from(response.body, "base64").byteLength;
      if (responseBytes > MAX_RESPONSE_BYTES) {
        controller.abort(new Error("Native web response budget exceeded"));
        budgetSignal.throwIfAborted();
      }
      const headers = new Headers(response.headers);
      if (response.cookies?.length) {
        headers.delete("set-cookie");
        for (const cookie of response.cookies) headers.append("set-cookie", cookie);
      }
      const bytes = [101, 204, 205, 304].includes(response.status) || request.method === "HEAD"
        ? null : Buffer.from(response.body, "base64");
      const result = new Response(bytes, { status: response.status, headers });
      Object.defineProperty(result, "url", { value: response.url });
      return result;
    }).finally(() => active.delete(requestId));
    jobs.add(task);
    try { return await raceAbort(task, requestSignal); }
    finally { jobs.delete(task); }
  };

  const renderPage: NativeBrowserRenderer = (browserRequest, _fetchHost, browserSignal) =>
    browserRenderer(browserRequest, hostFetch, browserSignal);

  try {
    let result: NativeWebResult;
    if (request.operation === "search") {
      try {
        const response = await raceAbort(searchWeb({ provider: request.provider, query: request.value, count: request.count, apiKey: request.apiKey }, {
          fetch: hostFetch,
          signal: budgetSignal,
          renderSearchPage: (browserRequest, browserSignal) => renderPage(browserRequest, hostFetch, browserSignal),
        }), budgetSignal);
        result = { content: [{ type: "text", text: renderSearchResult(response, request.value) }], details: { kind: "search", response }, requests };
      } catch (cause) {
        budgetSignal.throwIfAborted();
        const message = cause instanceof Error ? cause.message : "Native web search failed";
        result = { content: [{ type: "text", text: message }], details: { kind: "search", error: message }, requests };
      }
    } else {
      try {
        const page = await raceAbort(readWeb(request.value, { fetch: hostFetch, signal: budgetSignal }), budgetSignal);
        result = { ...page, requests };
      } catch (cause) {
        budgetSignal.throwIfAborted();
        const message = cause instanceof Error ? cause.message : "Native URL read failed";
        result = { content: [{ type: "text", text: message }], details: { kind: "url", method: "failed", error: message }, requests };
      }
    }
    signal?.throwIfAborted();
    console.info("[native-web]", JSON.stringify({ operation: request.operation, provider: request.provider,
      requests, elapsedMs: Date.now() - startedAt,
      status: result.details.error || result.details.method === "failed" ? "failed" : "completed" }));
    return result;
  } catch (cause) {
    if (cause instanceof WebResearchError && request.operation === "read") {
      return { content: [{ type: "text", text: cause.message }], details: { kind: "url", method: "failed", error: cause.message }, requests };
    }
    throw cause;
  } finally {
    controller.abort();
    for (const call of active.values()) call.abort();
    void Promise.allSettled([...jobs]);
  }
}
