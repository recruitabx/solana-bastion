/**
 * Transport-level fault injection: wraps any kit `RpcTransport` with a {@link FaultProfile}.
 *
 * Where {@link createMockCluster} exercises the real network stack, `chaosTransport` is for
 * pure unit tests (and browser environments): no sockets, fully deterministic with a seed, and
 * it produces the same error surfaces Bastion's HTTP transport produces, so classification
 * logic is exercised identically.
 */
import type { RpcTransport } from '@solana/kit';

import { HttpResponseError, MalformedResponseError } from '../http';
import { createSeededRandom, type FaultProfile } from './scenario';

export type ChaosTransportOptions = Readonly<{
  seed?: number;
  /** Injectable sleep for fake-timer tests. */
  sleep?: (ms: number) => Promise<void>;
}>;

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function chaosTransport(
  inner: RpcTransport,
  profile: FaultProfile,
  options: ChaosTransportOptions = {},
): RpcTransport {
  const random = createSeededRandom(options.seed ?? 1);
  const sleep = options.sleep ?? realSleep;
  let requestCounter = 0;

  return async function chaoticTransport<TResponse>(config: {
    payload: unknown;
    signal?: AbortSignal;
  }): Promise<TResponse> {
    requestCounter += 1;

    if (profile.latency) {
      const jitter = profile.latency.jitterMs ?? 0;
      await sleep(Math.max(0, profile.latency.baseMs + (random() * 2 - 1) * jitter));
    }
    if (profile.dropRate !== undefined && random() < profile.dropRate) {
      throw new TypeError('fetch failed (injected connection drop)');
    }
    if (profile.hangRate !== undefined && random() < profile.hangRate) {
      // Hang until the caller's signal aborts (their per-attempt timeout).
      await new Promise<never>((_resolve, reject) => {
        const onAbort = () =>
          reject(config.signal?.reason ?? new DOMException('Aborted', 'AbortError'));
        if (config.signal?.aborted) onAbort();
        else config.signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
    if (profile.rateLimit && requestCounter % profile.rateLimit.every === 0) {
      throw new HttpResponseError('chaos://injected', 429, profile.rateLimit.retryAfterMs ?? 1_000);
    }
    if (profile.httpError && requestCounter % profile.httpError.every === 0) {
      throw new HttpResponseError('chaos://injected', profile.httpError.status);
    }
    if (profile.malformedRate !== undefined && random() < profile.malformedRate) {
      throw new MalformedResponseError('chaos://injected');
    }
    const injectedCode =
      profile.rpcErrorOnMethods?.[
        (config.payload as { method?: string } | null)?.method ?? 'unknown'
      ];
    if (injectedCode !== undefined) {
      return {
        error: { code: injectedCode, message: `Injected RPC error ${injectedCode}` },
        id: (config.payload as { id?: unknown } | null)?.id ?? null,
        jsonrpc: '2.0',
      } as TResponse;
    }
    return await inner(config);
  };
}
