import { AsyncLocalStorage } from "node:async_hooks";
import type { WebFetch } from "../types.js";

export interface ScraperPorts {
  fetch: WebFetch;
  signal: AbortSignal;
  convertDocument(bytes: Uint8Array, extension: string, signal?: AbortSignal): Promise<{ content: string; ok: boolean; error?: string }>;
}

const context = new AsyncLocalStorage<ScraperPorts>();

export function withScraperPorts<T>(ports: ScraperPorts, run: () => Promise<T>): Promise<T> {
  return context.run(ports, run);
}

function ports(): ScraperPorts {
  const value = context.getStore();
  if (!value) throw new Error("URL scraper requires the host request context");
  value.signal.throwIfAborted();
  return value;
}

/** No global fetch fallback: every scraper HTTP request must use its own host. */
export const fetchFromHost: WebFetch = (input, init) => {
  const host = ports();
  return host.fetch(input, { ...init, signal: AbortSignal.any([host.signal, ...(init?.signal ? [init.signal] : [])]) });
};

export function convertBufferWithMarkit(bytes: Uint8Array, extension: string, signal?: AbortSignal) {
  const host = ports();
  return host.convertDocument(bytes, extension, signal ?? host.signal);
}
