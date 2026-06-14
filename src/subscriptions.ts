/**
 * WebSocket subscriptions support.
 *
 * Bastion's confirmation engine is deliberately polling-first: polling over the resilient HTTP
 * transport inherits every resilience property (failover, hedging, breakers), while WebSocket
 * delivery is a latency optimization with weaker guarantees (a reconnect window can silently
 * miss a notification). So WS is used to *accelerate* confirmation when available and is never
 * load-bearing: any WS failure quietly defers to polling.
 */
import { createSolanaRpcSubscriptions, type Commitment } from '@solana/kit';

import type { EndpointPool } from './pool';

export type BastionRpcSubscriptions = ReturnType<typeof createSolanaRpcSubscriptions>;

/**
 * Creates kit RPC subscriptions against the healthiest endpoint that advertises a WebSocket
 * URL. Returns undefined when none does. Call again after a failure to rotate onto the
 * current-best endpoint.
 */
export function createBastionRpcSubscriptions(
  pool: EndpointPool,
): BastionRpcSubscriptions | undefined {
  const candidates = [...pool.selectionOrder(), ...pool.endpoints].filter(
    (endpoint) => endpoint.wsUrl !== undefined,
  );
  const best = candidates[0];
  if (!best) return undefined;
  return createSolanaRpcSubscriptions(best.wsUrl!);
}

/**
 * Resolves when the signature reaches the given commitment via WebSocket notification.
 * Resolves `undefined` on ANY failure (connection refused, channel drop, abort): the caller's
 * polling loop remains the source of truth.
 */
export async function waitForSignatureViaWs(
  subscriptions: BastionRpcSubscriptions,
  signature: string,
  commitment: Commitment,
  abortSignal: AbortSignal,
): Promise<{ err: unknown } | undefined> {
  try {
    const notifications = await subscriptions
      .signatureNotifications(
        signature as Parameters<typeof subscriptions.signatureNotifications>[0],
        {
          commitment,
        },
      )
      .subscribe({ abortSignal });
    for await (const notification of notifications) {
      return { err: notification.value.err };
    }
    return undefined;
  } catch {
    return undefined;
  }
}
