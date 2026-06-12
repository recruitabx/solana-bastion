/**
 * Deterministic fault scenarios.
 *
 * Everything in the chaos tooling is driven by a seeded PRNG so that a failing scenario can be
 * reproduced exactly with the same seed. mulberry32 is small, fast, and good enough for fault
 * scheduling (this is not cryptography).
 */

export function createSeededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return function mulberry32() {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Fault profile applied to one mock endpoint. All fields optional; defaults are "no faults". */
export type FaultProfile = Readonly<{
  /** Probability [0..1] that a request's socket is destroyed mid-flight (network error). */
  dropRate?: number;
  /** Probability [0..1] that a request hangs forever (client sees a timeout). */
  hangRate?: number;
  /** Added latency per request: base +/- jitter (uniform), in milliseconds. */
  latency?: Readonly<{ baseMs: number; jitterMs?: number }>;
  /** Respond HTTP 429 to every Nth request, with the given Retry-After. */
  rateLimit?: Readonly<{ every: number; retryAfterMs?: number }>;
  /** Respond with this HTTP status to every Nth request. */
  httpError?: Readonly<{ status: number; every: number }>;
  /** Probability [0..1] that the response body is unparseable garbage. */
  malformedRate?: number;
  /** This endpoint reports state as of `slotLag` slots behind the cluster tip. */
  slotLag?: number;
  /** Respond with a JSON-RPC error envelope (given code) for specific methods. */
  rpcErrorOnMethods?: Readonly<Record<string, number>>;
}>;

export const NO_FAULTS: FaultProfile = {};

/** Per-endpoint request accounting, used by tests to assert routing behavior. */
export type EndpointStats = {
  requests: number;
  byMethod: Record<string, number>;
  rejected429: number;
  dropped: number;
  hung: number;
};
