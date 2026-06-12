/**
 * Retry timing primitives: full-jitter exponential backoff and deadline budgets.
 *
 * Full jitter (delay = random() * min(cap, base * 2^attempt)) is used instead of equal or
 * decorrelated jitter because it spreads retry storms across the widest window, which matters
 * when many clients lose the same endpoint at the same time.
 */

export type BackoffConfig = Readonly<{
  /** First retry delay upper bound, in milliseconds. */
  baseMs: number;
  /** Hard cap for any single delay, in milliseconds. */
  maxMs: number;
}>;

export const DEFAULT_BACKOFF: BackoffConfig = { baseMs: 250, maxMs: 4_000 };

/**
 * Computes the delay before retry number `attempt` (0-based: attempt 0 is the first retry).
 * `random` is injectable for deterministic tests.
 */
export function fullJitterDelayMs(
  attempt: number,
  config: BackoffConfig = DEFAULT_BACKOFF,
  random: () => number = Math.random,
): number {
  const exponentialCap = Math.min(config.maxMs, config.baseMs * 2 ** attempt);
  return random() * exponentialCap;
}

/** Tracks the remaining time budget for one logical operation. */
export class Deadline {
  readonly totalMs: number;
  readonly #startedAt: number;
  readonly #now: () => number;

  constructor(totalMs: number, now: () => number = Date.now) {
    this.totalMs = totalMs;
    this.#now = now;
    this.#startedAt = now();
  }

  remainingMs(): number {
    return Math.max(0, this.totalMs - (this.#now() - this.#startedAt));
  }

  exceeded(): boolean {
    return this.remainingMs() <= 0;
  }
}

/** Promise-based sleep that resolves early (rejects) if the signal aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError(signal));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(abortError(signal));
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function abortError(signal?: AbortSignal): unknown {
  return signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError');
}

/** True if the value is an abort error (DOMException or a signal reason rethrown as-is). */
export function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

/**
 * Combines an optional caller signal with a per-attempt timeout into one signal.
 * Returns the signal plus a cleanup function that must be called to release the timer.
 */
export function attemptSignal(
  timeoutMs: number,
  outer?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void; timedOut: () => boolean } {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new DOMException(`Attempt timed out after ${timeoutMs}ms`, 'TimeoutError'));
  }, timeoutMs);
  function onOuterAbort() {
    controller.abort(outer?.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
  }
  if (outer) {
    if (outer.aborted) onOuterAbort();
    else outer.addEventListener('abort', onOuterAbort, { once: true });
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      outer?.removeEventListener('abort', onOuterAbort);
    },
    timedOut: () => timedOut,
  };
}
