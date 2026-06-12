import type { RpcTransport } from '@solana/kit';

import {
  attemptSignal,
  Deadline,
  DEFAULT_BACKOFF,
  fullJitterDelayMs,
  isAbortError,
  sleep,
  type BackoffConfig,
} from './backoff';
import {
  AllEndpointsFailedError,
  DeadlineExceededError,
  RateLimitedError,
  type AttemptRecord,
} from './errors';
import type { EventBus, FailureKind } from './events';
import { HttpResponseError, MalformedResponseError } from './http';
import { isEndpointHealthRpcError, isHedgeableMethod, isRetryableMethod } from './methods';
import type { EndpointPool, EndpointRuntime } from './pool';

export type RetryConfig = Readonly<{
  /** Maximum endpoint attempts per request (hedges not counted). Default 4. */
  maxAttempts?: number;
  /** Timeout for any single attempt. Default 10_000ms. */
  perAttemptTimeoutMs?: number;
  /** Total budget for the request including retries and cooldown waits. Default 30_000ms. */
  overallDeadlineMs?: number;
  backoff?: Partial<BackoffConfig>;
}>;

export type HedgingConfig = Readonly<{
  /**
   * Hedged reads: when an idempotent request has not answered within an adaptive delay, a
   * duplicate is fired at the next-best endpoint and the first success wins. Default true.
   * `sendTransaction` is never hedged.
   */
  enabled?: boolean;
  /** Fixed hedge delay; when omitted, adapts to the endpoint's EWMA latency. */
  delayMs?: number;
  /** Floor for the adaptive delay. Default 150ms. */
  minDelayMs?: number;
}>;

export type BastionTransportConfig = Readonly<{
  pool: EndpointPool;
  bus: EventBus;
  retry?: RetryConfig;
  hedging?: HedgingConfig;
  now?: () => number;
  random?: () => number;
}>;

const RESOLVED_RETRY_DEFAULTS = {
  maxAttempts: 4,
  perAttemptTimeoutMs: 10_000,
  overallDeadlineMs: 30_000,
};

/** Internal: a classified single-attempt failure, with its diagnostics record. */
class AttemptFailure extends Error {
  readonly kind: FailureKind;
  readonly record: AttemptRecord;
  constructor(kind: FailureKind, record: AttemptRecord, cause: unknown) {
    super(record.message, { cause });
    this.name = 'AttemptFailure';
    this.kind = kind;
    this.record = record;
  }
}

function methodOfPayload(payload: unknown): string {
  if (Array.isArray(payload)) return 'batch';
  if (payload !== null && typeof payload === 'object' && 'method' in payload) {
    const method = (payload as { method: unknown }).method;
    if (typeof method === 'string') return method;
  }
  return 'unknown';
}

function payloadAllows(
  payload: unknown,
  method: string,
  classify: (method: string) => boolean,
): boolean {
  if (method === 'batch' && Array.isArray(payload)) {
    return payload.every((entry) => payloadAllows(entry, methodOfPayload(entry), classify));
  }
  // Unknown payload shapes get the most conservative treatment: we never duplicate or retry
  // what we cannot read.
  if (method === 'unknown') return false;
  return classify(method);
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/** Extracts `result.context.slot` if the response envelope carries one (many read APIs do). */
function slotOfEnvelope(envelope: unknown): bigint | undefined {
  if (envelope === null || typeof envelope !== 'object') return undefined;
  const result = (envelope as { result?: unknown }).result;
  if (result === null || typeof result !== 'object') return undefined;
  const context = (result as { context?: unknown }).context;
  if (context === null || typeof context !== 'object') return undefined;
  const slot = (context as { slot?: unknown }).slot;
  if (typeof slot === 'bigint') return slot;
  if (typeof slot === 'number' && Number.isFinite(slot)) return BigInt(Math.floor(slot));
  return undefined;
}

function rpcErrorCodeOfEnvelope(envelope: unknown): number | undefined {
  if (envelope === null || typeof envelope !== 'object') return undefined;
  const error = (envelope as { error?: unknown }).error;
  if (error === null || typeof error === 'undefined' || typeof error !== 'object')
    return undefined;
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'number') return code;
  if (typeof code === 'bigint') return Number(code);
  return undefined;
}

/**
 * Creates Bastion's resilient {@link RpcTransport}: health-aware endpoint selection, retries
 * with full-jitter backoff, automatic failover, hedged reads, rate-limit cooldowns, and typed
 * failures carrying per-endpoint attempt history.
 *
 * The returned function is a drop-in kit transport: pass it to `createSolanaRpcFromTransport`
 * or use it anywhere a kit `RpcTransport` is accepted.
 *
 * @example
 * ```ts
 * import { createSolanaRpcFromTransport } from '@solana/kit';
 * const rpc = createSolanaRpcFromTransport(createBastionTransport({ pool, bus }));
 * ```
 */
export function createBastionTransport(config: BastionTransportConfig): RpcTransport {
  const { pool, bus } = config;
  const now = config.now ?? Date.now;
  const random = config.random ?? Math.random;
  const retry = { ...RESOLVED_RETRY_DEFAULTS, ...config.retry };
  const backoff: BackoffConfig = { ...DEFAULT_BACKOFF, ...config.retry?.backoff };
  const hedgingEnabled = config.hedging?.enabled ?? true;
  const hedgingMinDelayMs = config.hedging?.minDelayMs ?? 150;

  function hedgeDelayFor(endpoint: EndpointRuntime): number {
    if (config.hedging?.delayMs !== undefined) return config.hedging.delayMs;
    const ewma = endpoint.health.ewmaLatencyMs;
    const adaptive = ewma === undefined ? 500 : ewma * 1.5 + 50;
    return Math.min(
      Math.max(hedgingMinDelayMs, adaptive),
      Math.max(hedgingMinDelayMs, retry.perAttemptTimeoutMs / 2),
    );
  }

  async function executeOnEndpoint<TResponse>(
    endpoint: EndpointRuntime,
    payload: unknown,
    method: string,
    attempt: number,
    hedged: boolean,
    retryable: boolean,
    attemptsRemain: boolean,
    outerSignal: AbortSignal | undefined,
    timeoutMs: number,
  ): Promise<{ envelope: TResponse; retryEnvelopeError?: AttemptFailure }> {
    const startedAt = now();
    const { signal, cleanup, timedOut } = attemptSignal(timeoutMs, outerSignal);
    endpoint.breaker.onRequestStarted();
    bus.emit({
      type: 'request:start',
      method,
      endpoint: endpoint.label,
      attempt,
      hedged,
      at: startedAt,
    });
    try {
      const envelope = await endpoint.transport<TResponse>({ payload, signal });
      const latencyMs = now() - startedAt;

      // A JSON-RPC error envelope that signals endpoint sickness (e.g. "node is behind") is an
      // endpoint failure for routing purposes, even though HTTP succeeded.
      const rpcErrorCode = rpcErrorCodeOfEnvelope(envelope);
      if (rpcErrorCode !== undefined && isEndpointHealthRpcError(rpcErrorCode)) {
        const record: AttemptRecord = {
          endpoint: endpoint.label,
          method,
          kind: 'rpc-error',
          message: `JSON-RPC error ${rpcErrorCode} (endpoint unhealthy)`,
          latencyMs,
          rpcErrorCode,
        };
        pool.reportFailure(endpoint, 'rpc-error', latencyMs);
        bus.emit({
          type: 'request:failure',
          method,
          endpoint: endpoint.label,
          attempt,
          hedged,
          latencyMs,
          kind: 'rpc-error',
          message: record.message,
          at: now(),
        });
        const failure = new AttemptFailure('rpc-error', record, envelope);
        if (retryable && attemptsRemain) throw failure;
        // Out of retries (or a send): hand the envelope to kit, which will raise the
        // appropriate SolanaError for the caller.
        return { envelope, retryEnvelopeError: failure };
      }

      const slot = slotOfEnvelope(envelope);
      if (slot !== undefined) pool.observeSlot(endpoint, slot);
      pool.reportSuccess(endpoint, latencyMs);
      bus.emit({
        type: 'request:success',
        method,
        endpoint: endpoint.label,
        attempt,
        hedged,
        latencyMs,
        at: now(),
      });
      return { envelope };
    } catch (error) {
      if (error instanceof AttemptFailure) throw error;
      const latencyMs = now() - startedAt;
      let kind: FailureKind;
      let httpStatus: number | undefined;
      let retryAfterMs: number | undefined;
      if (timedOut()) {
        kind = 'timeout';
      } else if (isAbortError(error) || outerSignal?.aborted || signal.aborted) {
        kind = 'aborted';
      } else if (error instanceof HttpResponseError) {
        httpStatus = error.status;
        if (error.status === 429) {
          kind = 'rate-limit';
          retryAfterMs = error.retryAfterMs ?? undefined;
        } else {
          kind = 'http';
        }
      } else if (error instanceof MalformedResponseError) {
        kind = 'malformed';
      } else {
        kind = 'network';
      }

      if (kind === 'aborted') {
        // Caller cancellation or a lost hedge race: not an endpoint failure.
        endpoint.breaker.onRequestAborted();
        pool.reportFailure(endpoint, 'aborted', latencyMs);
        throw error;
      }

      const record: AttemptRecord = {
        endpoint: endpoint.label,
        method,
        kind,
        message: messageOf(error),
        latencyMs,
        ...(httpStatus !== undefined ? { httpStatus } : {}),
      };
      pool.reportFailure(
        endpoint,
        kind,
        latencyMs,
        retryAfterMs !== undefined ? { retryAfterMs } : undefined,
      );
      bus.emit({
        type: 'request:failure',
        method,
        endpoint: endpoint.label,
        attempt,
        hedged,
        latencyMs,
        kind,
        message: record.message,
        at: now(),
      });
      throw new AttemptFailure(kind, record, error);
    } finally {
      cleanup();
    }
  }

  /**
   * Runs one attempt, optionally racing a hedge request on the next-best endpoint when the
   * primary is slow. Whichever settles successfully first wins; the loser is aborted (and its
   * abort is not held against its endpoint's health).
   */
  async function attemptWithHedge<TResponse>(
    primary: EndpointRuntime,
    hedge: EndpointRuntime | undefined,
    payload: unknown,
    method: string,
    attempt: number,
    retryable: boolean,
    attemptsRemain: boolean,
    outerSignal: AbortSignal | undefined,
    timeoutMs: number,
    onHedgeFired?: () => void,
  ): Promise<{ envelope: TResponse; retryEnvelopeError?: AttemptFailure }> {
    const primaryAbort = new AbortController();
    const hedgeAbort = new AbortController();
    const linkOuter = () => {
      primaryAbort.abort(outerSignal?.reason);
      hedgeAbort.abort(outerSignal?.reason);
    };
    outerSignal?.addEventListener('abort', linkOuter, { once: true });

    try {
      return await new Promise<{ envelope: TResponse; retryEnvelopeError?: AttemptFailure }>(
        (resolve, reject) => {
          let settled = false;
          let pending = 1;
          let firstFailure: AttemptFailure | undefined;
          let hedgeTimer: ReturnType<typeof setTimeout> | undefined;

          const onSuccess = (value: {
            envelope: TResponse;
            retryEnvelopeError?: AttemptFailure;
          }) => {
            if (settled) return;
            settled = true;
            if (hedgeTimer !== undefined) clearTimeout(hedgeTimer);
            primaryAbort.abort();
            hedgeAbort.abort();
            resolve(value);
          };
          const onFailure = (error: unknown) => {
            pending -= 1;
            if (settled) return;
            if (error instanceof AttemptFailure && firstFailure === undefined) {
              firstFailure = error;
            }
            if (pending === 0) {
              settled = true;
              if (hedgeTimer !== undefined) clearTimeout(hedgeTimer);
              reject(firstFailure ?? error);
            }
          };

          executeOnEndpoint<TResponse>(
            primary,
            payload,
            method,
            attempt,
            false,
            retryable,
            attemptsRemain,
            primaryAbort.signal,
            timeoutMs,
          ).then(onSuccess, onFailure);

          if (hedge !== undefined) {
            const delay = hedgeDelayFor(primary);
            hedgeTimer = setTimeout(() => {
              if (settled) return;
              pending += 1;
              onHedgeFired?.();
              bus.emit({
                type: 'request:hedge',
                method,
                primaryEndpoint: primary.label,
                hedgeEndpoint: hedge.label,
                afterMs: delay,
                at: now(),
              });
              executeOnEndpoint<TResponse>(
                hedge,
                payload,
                method,
                attempt,
                true,
                retryable,
                attemptsRemain,
                hedgeAbort.signal,
                timeoutMs,
              ).then(onSuccess, onFailure);
            }, delay);
          }
        },
      );
    } finally {
      outerSignal?.removeEventListener('abort', linkOuter);
    }
  }

  return async function bastionTransport<TResponse>(transportConfig: {
    payload: unknown;
    signal?: AbortSignal;
  }): Promise<TResponse> {
    const { payload, signal } = transportConfig;
    const method = methodOfPayload(payload);
    // Retrying resends the SAME bytes, so even sendTransaction may fail over (same signature
    // cannot land twice). Hedging fires concurrent duplicates and stays reads-only.
    const retryable = payloadAllows(payload, method, isRetryableMethod);
    const hedgeable = payloadAllows(payload, method, isHedgeableMethod);
    const maxAttempts = retryable ? retry.maxAttempts : 1;
    const deadline = new Deadline(retry.overallDeadlineMs, now);
    const attempts: AttemptRecord[] = [];
    const tried = new Set<number>();

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
      const remaining = deadline.remainingMs();
      if (remaining < 5) break;

      let candidates = pool.selectionOrder(tried);
      if (candidates.length === 0 && tried.size > 0) {
        // Every untried endpoint is unavailable; allow revisiting previously tried ones.
        tried.clear();
        candidates = pool.selectionOrder(tried);
      }
      if (candidates.length === 0) {
        // The whole pool is cooling down. Wait out the earliest cooldown if the deadline allows.
        const wait = pool.earliestAvailabilityMs();
        if (wait === undefined || wait + 25 >= remaining) break;
        await sleep(wait + 25, signal);
        candidates = pool.selectionOrder(tried);
        if (candidates.length === 0) break;
      }

      const primary = candidates[0]!;
      const hedge =
        hedgingEnabled && hedgeable && candidates.length > 1 ? candidates[1] : undefined;
      tried.add(primary.id);

      const timeoutMs = Math.min(retry.perAttemptTimeoutMs, Math.max(5, remaining));
      const attemptsRemain = attempt < maxAttempts - 1 && !deadline.exceeded();
      try {
        const { envelope } = await attemptWithHedge<TResponse>(
          primary,
          hedge,
          payload,
          method,
          attempt,
          retryable,
          attemptsRemain,
          signal,
          timeoutMs,
          // A hedge endpoint only counts as "tried" if the hedge actually fired.
          hedge ? () => tried.add(hedge.id) : undefined,
        );
        return envelope;
      } catch (error) {
        if (signal?.aborted) throw signal.reason ?? error;
        if (!(error instanceof AttemptFailure)) throw error;
        attempts.push(error.record);
        if (!retryable) break;
        if (attempt < maxAttempts - 1 && !deadline.exceeded()) {
          const delayMs = fullJitterDelayMs(attempt, backoff, random);
          bus.emit({
            type: 'request:retry',
            method,
            endpoint: error.record.endpoint,
            attempt,
            delayMs,
            reason: error.kind,
            at: now(),
          });
          if (delayMs > 0 && delayMs < deadline.remainingMs()) await sleep(delayMs, signal);
        }
      }
    }

    if (attempts.length > 0 && attempts.every((a) => a.kind === 'rate-limit')) {
      throw new RateLimitedError(method, attempts, pool.earliestAvailabilityMs());
    }
    if (deadline.exceeded()) {
      throw new DeadlineExceededError(method, retry.overallDeadlineMs, attempts);
    }
    throw new AllEndpointsFailedError(method, attempts);
  };
}
