/** Apply only around optional memory I/O; authorization and business saves stay outside. */
export async function readOptionalMemory<T>(read: () => Promise<T>, fallback: T,
  options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<T> {
  options.signal?.throwIfAborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(read).catch(error => {
        options.signal?.throwIfAborted();
        if (error instanceof Error && error.name === "AbortError") throw error;
        return fallback;
      }),
      new Promise<T>((resolve, reject) => {
        timer = setTimeout(() => resolve(fallback), options.timeoutMs ?? 1500);
        if (options.signal) {
          onAbort = () => reject(options.signal!.reason ?? new DOMException("Aborted", "AbortError"));
          options.signal.addEventListener("abort", onAbort, { once: true });
        }
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) options.signal?.removeEventListener("abort", onAbort);
  }
}
