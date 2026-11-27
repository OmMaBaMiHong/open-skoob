import { readOptionalMemory } from "../optional-read.js";

/** Failures that may degrade a memory read without weakening identity or grants. */
const TRANSIENT_CODES = new Set([
  "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE", "ENETUNREACH", "EHOSTUNREACH",
  "57P01", "08000", "08003", "08006", "08001",
]);

export function isBestEffortMemoryFailure(error: unknown): boolean {
  if (error instanceof Error) {
    if (error.name === "AbortError") return false;
    if (error.message === "MEMORY_READ_SNAPSHOT_STALE"
      || error.message === "MEMORY_READ_SOURCE_STALE"
      || error.message === "MEMORY_INDEX_INCOMPLETE"
      || error.message === "MEMORY_INDEX_UNAVAILABLE"
      || error.message === "MEMORY_STORAGE_UNAVAILABLE") return true;
    const code = (error as Error & { code?: unknown }).code;
    return typeof code === "string" && TRANSIENT_CODES.has(code);
  }
  return false;
}

/** Bound optional reads while allowing invalid scope/data and other unexpected failures to propagate. */
export async function readBestEffortMemory<T>(read: () => Promise<T>, fallback: T,
  options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<T> {
  let fatal: unknown;
  let failed = false;
  let result: T;
  try {
    result = await readOptionalMemory(async () => {
      try {
        return await read();
      } catch (error) {
        if (isBestEffortMemoryFailure(error)) return fallback;
        failed = true;
        fatal = error;
        throw new DOMException("Optional memory read failed validation", "AbortError");
      }
    }, fallback, options);
  } catch (error) {
    if (failed) throw fatal;
    throw error;
  }
  if (failed) throw fatal;
  return result;
}

export function emptyReadResult(snapshotDigest: string) {
  return { snapshotDigest, items: [] as import("../contracts.js").MemoryReadSearchResult["items"], nextOffset: null };
}
