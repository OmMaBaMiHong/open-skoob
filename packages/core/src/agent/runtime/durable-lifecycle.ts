/** Scheduling is shared; each host retains its own lease CAS and recovery policy. */
export function createExecutionLeasePump(options: {
  signal: AbortSignal; pollIntervalMs: number; renewIntervalMs: number;
  /** Some hosts keep their lease while cancelled paid work drains its receipt. */
  continueOnAbort?: boolean;
  renew: () => Promise<void>; poll?: () => Promise<void>; onError: (error: unknown) => void;
  now?: () => number;
}) {
  const now = options.now ?? (() => Date.now());
  let lastRenewed = now(), busy = false, stopped = false;
  const tick = async () => {
    if (busy || stopped || options.signal.aborted && !options.continueOnAbort) return;
    busy = true;
    try {
      if (now() - lastRenewed >= options.renewIntervalMs) { await options.renew(); lastRenewed = now(); }
      if (!stopped && (!options.signal.aborted || options.continueOnAbort)) await options.poll?.();
    } catch (error) { options.onError(error); }
    finally { busy = false; }
  };
  const timer = setInterval(() => { void tick(); }, options.pollIntervalMs);
  timer.unref?.();
  return { tick, stop: () => { stopped = true; clearInterval(timer); } };
}

/** A committed receipt is authoritative. Hosts own storage, policy and uncertainty classification. */
export async function runToolReceiptLifecycle<TPrepared, TResult>(options: {
  prepare: () => Promise<TPrepared>;
  restore: (prepared: TPrepared) => { value: TResult } | undefined;
  start?: (prepared: TPrepared) => Promise<void>;
  invoke: (prepared: TPrepared) => Promise<TResult>;
  settle: (prepared: TPrepared, result: TResult) => Promise<void>;
  onError?: (prepared: TPrepared, error: unknown) => Promise<TResult>;
}): Promise<TResult> {
  const prepared = await options.prepare();
  const prior = options.restore(prepared);
  if (prior) return prior.value;
  await options.start?.(prepared);
  try {
    const result = await options.invoke(prepared);
    await options.settle(prepared, result);
    return result;
  } catch (error) {
    if (options.onError) return options.onError(prepared, error);
    throw error;
  }
}
