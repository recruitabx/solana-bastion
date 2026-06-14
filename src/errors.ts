import type { FailureKind } from './events';

/** One failed attempt against one endpoint, kept for diagnostics on thrown errors. */
export type AttemptRecord = Readonly<{
  endpoint: string;
  method: string;
  kind: FailureKind;
  message: string;
  latencyMs: number;
  httpStatus?: number;
  rpcErrorCode?: number;
}>;

/** Base class for every error Bastion throws on purpose. */
export class BastionError extends Error {
  readonly code: string;
  constructor(code: string, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
  }
}

function describeAttempts(attempts: readonly AttemptRecord[]): string {
  if (attempts.length === 0) return 'no attempts were made';
  return attempts
    .map((a) => `${a.endpoint} (${a.kind}${a.httpStatus ? ` ${a.httpStatus}` : ''}: ${a.message})`)
    .join('; ');
}

/** Every candidate endpoint failed for a single logical request. */
export class AllEndpointsFailedError extends BastionError {
  readonly attempts: readonly AttemptRecord[];
  constructor(method: string, attempts: readonly AttemptRecord[]) {
    super(
      'ALL_ENDPOINTS_FAILED',
      `All endpoints failed for ${method}: ${describeAttempts(attempts)}. ` +
        `Check endpoint URLs and network connectivity, or add more endpoints to the pool.`,
    );
    this.attempts = attempts;
  }
}

/** Every candidate endpoint is rate-limiting us; honoring cooldowns instead of hammering. */
export class RateLimitedError extends BastionError {
  readonly attempts: readonly AttemptRecord[];
  /** Milliseconds until the earliest endpoint cooldown expires, if known. */
  readonly retryAfterMs: number | undefined;
  constructor(method: string, attempts: readonly AttemptRecord[], retryAfterMs?: number) {
    super(
      'RATE_LIMITED',
      `All endpoints are rate-limiting ${method}${
        retryAfterMs !== undefined
          ? `; earliest cooldown ends in ~${Math.ceil(retryAfterMs)}ms`
          : ''
      }. Respecting server cooldowns instead of retrying immediately. ` +
        `Add endpoints with higher rate limits or spread the load further.`,
    );
    this.attempts = attempts;
    this.retryAfterMs = retryAfterMs;
  }
}

/** The overall deadline budget for an operation elapsed before it could complete. */
export class DeadlineExceededError extends BastionError {
  readonly attempts: readonly AttemptRecord[];
  constructor(operation: string, deadlineMs: number, attempts: readonly AttemptRecord[]) {
    super(
      'DEADLINE_EXCEEDED',
      `${operation} did not complete within its ${deadlineMs}ms deadline ` +
        `(${attempts.length} attempt(s): ${describeAttempts(attempts)}).`,
    );
    this.attempts = attempts;
  }
}

/**
 * The transaction's blockhash expired (the network's block height passed
 * `lastValidBlockHeight`) without the transaction landing. Rebroadcasting the same bytes can no
 * longer succeed. Rebuild with a fresh blockhash and re-sign, or enable `resignOnExpiry`.
 */
export class TransactionExpiredError extends BastionError {
  readonly signature: string;
  readonly lastValidBlockHeight: bigint;
  constructor(signature: string, lastValidBlockHeight: bigint) {
    super(
      'TRANSACTION_EXPIRED',
      `Transaction ${signature} expired: block height passed ${lastValidBlockHeight} before it landed. ` +
        `It can no longer be included. Rebuild with a fresh blockhash (or set resignOnExpiry: true).`,
    );
    this.signature = signature;
    this.lastValidBlockHeight = lastValidBlockHeight;
  }
}

/** The transaction landed on-chain but failed during execution. */
export class TransactionFailedError extends BastionError {
  readonly signature: string;
  /** The `err` object reported by the cluster for this transaction. */
  readonly transactionError: unknown;
  constructor(signature: string, transactionError: unknown) {
    super(
      'TRANSACTION_FAILED',
      `Transaction ${signature} landed but failed on-chain: ${stringifyWithBigInts(transactionError)}`,
    );
    this.signature = signature;
    this.transactionError = transactionError;
  }
}

/** RPC error payloads may contain bigints (kit parses all integers as bigint). */
function stringifyWithBigInts(value: unknown): string {
  try {
    return JSON.stringify(value, (_key, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
  } catch {
    return String(value);
  }
}

/** Jito delivery failed and the policy was `mev-strict`, so no RPC fallback was attempted. */
export class MevProtectionUnavailableError extends BastionError {
  constructor(reason: string) {
    super(
      'MEV_PROTECTION_UNAVAILABLE',
      `Jito delivery failed (${reason}) and fallbackPolicy is 'mev-strict', so the transaction was ` +
        `not broadcast over regular RPC. Use fallbackPolicy: 'deliver' to trade MEV protection for delivery.`,
    );
  }
}

/** Guard rail: chaos tooling refuses to target anything but localhost. */
export class ChaosSafetyError extends BastionError {
  constructor(url: string) {
    super(
      'CHAOS_SAFETY',
      `Refusing to run chaos against non-local endpoint ${url}. ` +
        `Fault injection is only allowed against 127.0.0.1/localhost targets.`,
    );
  }
}

/** Configuration problems detected up front, so they fail fast and clearly. */
export class BastionConfigError extends BastionError {
  constructor(message: string) {
    super('CONFIG', message);
  }
}
