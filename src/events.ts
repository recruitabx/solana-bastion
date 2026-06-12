/**
 * Bastion's typed event stream.
 *
 * Every component (transport, pool, breaker, conductor, Jito router) reports through this single
 * channel. The OpenTelemetry adapter, the diagnostics CLI, and user `onEvent` callbacks are all
 * consumers of the same stream, which keeps the core dependency-free and the integrations thin.
 */

/** How a failed request attempt was classified. Drives retry and health decisions. */
export type FailureKind =
  | 'network' // socket-level failure: DNS, refused, reset, fetch failure
  | 'timeout' // per-attempt timeout elapsed
  | 'http' // non-2xx HTTP status (other than 429)
  | 'rate-limit' // HTTP 429
  | 'rpc-error' // JSON-RPC error envelope indicating an unhealthy endpoint (e.g. node behind)
  | 'malformed' // response body was not valid JSON-RPC
  | 'aborted'; // the caller's own AbortSignal fired

export type EndpointHealthState = 'healthy' | 'degraded' | 'cooldown' | 'down';
export type BreakerState = 'closed' | 'open' | 'half-open';

export type TransactionStage =
  | 'built'
  | 'simulated'
  | 'signed'
  | 'sent'
  | 'rebroadcast'
  | 'confirmed'
  | 'expired'
  | 'failed';

export type BastionEvent =
  | {
      type: 'request:start';
      method: string;
      endpoint: string;
      attempt: number;
      hedged: boolean;
      at: number;
    }
  | {
      type: 'request:success';
      method: string;
      endpoint: string;
      attempt: number;
      hedged: boolean;
      latencyMs: number;
      at: number;
    }
  | {
      type: 'request:failure';
      method: string;
      endpoint: string;
      attempt: number;
      hedged: boolean;
      latencyMs: number;
      kind: FailureKind;
      message: string;
      at: number;
    }
  | {
      type: 'request:retry';
      method: string;
      endpoint: string;
      attempt: number;
      delayMs: number;
      reason: FailureKind;
      at: number;
    }
  | {
      type: 'request:hedge';
      method: string;
      primaryEndpoint: string;
      hedgeEndpoint: string;
      afterMs: number;
      at: number;
    }
  | {
      type: 'endpoint:state';
      endpoint: string;
      state: EndpointHealthState;
      reason?: string;
      at: number;
    }
  | { type: 'breaker'; endpoint: string; state: BreakerState; at: number }
  | {
      type: 'tx:stage';
      stage: TransactionStage;
      /** Correlates all stages of one logical send, across re-signs. */
      txId: string;
      signature?: string;
      endpoint?: string;
      route?: 'rpc' | 'jito';
      slot?: bigint;
      detail?: string;
      at: number;
    }
  | { type: 'jito'; phase: 'sent' | 'fallback' | 'failed'; reason?: string; at: number };

export type BastionEventListener = (event: BastionEvent) => void;

export interface EventBus {
  emit(event: BastionEvent): void;
  /** Subscribe to all events. Returns an unsubscribe function. */
  on(listener: BastionEventListener): () => void;
}

/**
 * Creates the internal event bus. A listener that throws does not break other listeners or the
 * code path that emitted the event; observability must never take the data path down.
 */
export function createEventBus(): EventBus {
  const listeners = new Set<BastionEventListener>();
  return {
    emit(event) {
      for (const listener of listeners) {
        try {
          listener(event);
        } catch {
          // Listeners are observers; their failures are not the data path's problem.
        }
      }
    },
    on(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
