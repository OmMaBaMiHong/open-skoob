import { createExecutionLeasePump } from "../agent/runtime/durable-lifecycle.js";

/** A failed renewal request is not proof that the last confirmed lease was lost. */
export function createWorkflowLeaseHeartbeat(options: {
  signal: AbortSignal; leaseMs: number; heartbeatMs: number; claimedAt: number;
  now: () => number; renew: () => Promise<boolean>; onLost: (cause?: unknown) => void;
}) {
  let confirmedAt = options.claimedAt;
  return createExecutionLeasePump({
    signal: options.signal, pollIntervalMs: options.heartbeatMs, renewIntervalMs: 0, now: options.now,
    renew: async () => {
      // Start time is conservative: a slow successful request must not extend our
      // local view beyond the expiry actually written by the database.
      const startedAt = options.now();
      try {
        if (!await options.renew()) { options.onLost(); return; }
        confirmedAt = startedAt;
      } catch (error) {
        if (options.now() >= confirmedAt + options.leaseMs) options.onLost(error);
        else console.warn("[workflow] lease renewal temporarily unavailable; retrying within the confirmed lease", error instanceof Error ? error.message : String(error));
      }
    },
    onError: options.onLost,
  });
}
