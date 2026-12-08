import { performance } from "node:perf_hooks";
import log from "./logger.js";

const lagLog = log.child("event-loop");

/** Requests the daemon is serving right now, so a stall can name what was running. */
const inFlight = new Map<number, string>();
let nextId = 0;

/** Record a request as in flight; call the returned function when it finishes. */
export function trackInFlight(label: string): () => void {
  const id = nextId++;
  inFlight.set(id, label);
  return () => inFlight.delete(id);
}

/**
 * Log whenever a timer fires more than `thresholdMs` late — the event loop (or the
 * host under it) was stalled for that long, and every request waited with it (#1433).
 * The timer is unref'd, so it never holds the process open.
 */
export function startEventLoopLagMonitor(intervalMs = 1000, thresholdMs = 500): NodeJS.Timeout {
  let expected = performance.now() + intervalMs;
  const timer = setInterval(() => {
    const now = performance.now();
    const lagMs = Math.round(now - expected);
    expected = now + intervalMs;
    if (lagMs > thresholdMs) {
      // Newest first: a long-poll held open for minutes says little about this stall.
      const running = [...inFlight.values()].reverse();
      lagLog.warn("event loop stalled", {
        lagMs,
        inFlightCount: running.length,
        inFlight: running.slice(0, 20),
      });
    }
  }, intervalMs);
  timer.unref();
  return timer;
}
