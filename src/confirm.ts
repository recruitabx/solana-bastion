/**
 * The confirmation engine: polling-first signature watching with blockhash-lifetime tracking
 * and same-signature rebroadcast.
 *
 * Key safety property: a transaction is only ever RE-BROADCAST (same signed bytes, same
 * signature, idempotent on-chain) while its blockhash is provably still valid. Once the
 * network's block height passes `lastValidBlockHeight`, the engine performs one final status
 * check (statuses can lag height by a beat) and then reports {@link TransactionExpiredError}.
 * Re-signing is a different operation with different risks and is owned by the conductor.
 */
import type { Commitment, Signature } from '@solana/kit';

import { sleep } from './backoff';
import { TransactionExpiredError, TransactionFailedError } from './errors';

const COMMITMENT_ORDER: Record<string, number> = { processed: 0, confirmed: 1, finalized: 2 };

export function meetsCommitment(actual: string | undefined, wanted: Commitment): boolean {
  if (actual === undefined) return false;
  return (COMMITMENT_ORDER[actual] ?? -1) >= (COMMITMENT_ORDER[wanted] ?? 99);
}

/** The minimal RPC surface the engine needs (satisfied by Bastion's kit RPC). */
export type ConfirmationRpc = Readonly<{
  getSignatureStatuses(
    signatures: readonly Signature[],
    config?: Readonly<{ searchTransactionHistory?: boolean }>,
  ): {
    send(options?: { abortSignal?: AbortSignal }): Promise<
      Readonly<{
        value: readonly (Readonly<{
          confirmationStatus: string | null;
          err: unknown;
          slot: bigint;
        }> | null)[];
      }>
    >;
  };
  getBlockHeight(config?: Readonly<{ commitment?: Commitment }>): {
    send(options?: { abortSignal?: AbortSignal }): Promise<bigint>;
  };
}>;

export type WatchConfirmationParams = Readonly<{
  rpc: ConfirmationRpc;
  signature: Signature;
  /**
   * Block height past which a blockhash-lifetime transaction can no longer land. Omit for
   * durable-nonce transactions, which never expire on block height - termination then comes
   * from confirmation, an on-chain failure, or the caller's `abortSignal`.
   */
  lastValidBlockHeight?: bigint | undefined;
  commitment: Commitment;
  /** Re-send the same signed bytes. Errors are reported, never fatal (the next tick retries). */
  rebroadcast?: (() => Promise<void>) | undefined;
  /** Resolves when a WS notification says the signature reached commitment; never rejects. */
  wsConfirmation?: Promise<{ err: unknown } | undefined> | undefined;
  pollIntervalMs?: number;
  rebroadcastIntervalMs?: number;
  abortSignal?: AbortSignal | undefined;
  onRebroadcast?: (() => void) | undefined;
  onRebroadcastError?: ((error: unknown) => void) | undefined;
  now?: () => number;
}>;

export type ConfirmationOutcome = Readonly<{
  slot: bigint;
  confirmationStatus: Commitment;
  rebroadcasts: number;
}>;

export async function watchConfirmation(
  params: WatchConfirmationParams,
): Promise<ConfirmationOutcome> {
  const {
    rpc,
    signature,
    lastValidBlockHeight,
    commitment,
    rebroadcast,
    abortSignal,
    onRebroadcast,
    onRebroadcastError,
  } = params;
  const pollIntervalMs = params.pollIntervalMs ?? 500;
  const rebroadcastIntervalMs = params.rebroadcastIntervalMs ?? 2_000;
  const now = params.now ?? Date.now;

  let rebroadcasts = 0;
  let lastBroadcastAt = now(); // The initial send counts as the first broadcast.
  // Holder object: TS control flow does not track closure writes to a plain `let`.
  const ws: { resolved: { err: unknown } | undefined | 'pending' } = { resolved: 'pending' };
  const wsConfirmation = params.wsConfirmation?.then((value) => {
    ws.resolved = value;
    return value;
  });

  const sendOptions = abortSignal ? { abortSignal } : undefined;

  async function statusCheck(): Promise<ConfirmationOutcome | undefined> {
    const { value } = await rpc.getSignatureStatuses([signature]).send(sendOptions);
    const status = value[0];
    if (!status) return undefined;
    if (status.err !== null && status.err !== undefined) {
      throw new TransactionFailedError(signature, status.err);
    }
    if (meetsCommitment(status.confirmationStatus ?? undefined, commitment)) {
      return {
        confirmationStatus: commitment,
        rebroadcasts,
        slot: status.slot,
      };
    }
    return undefined;
  }

  for (;;) {
    if (abortSignal?.aborted) {
      throw abortSignal.reason ?? new DOMException('Aborted', 'AbortError');
    }

    // WS acceleration: a notification short-circuits straight to a verification poll.
    const wsOutcome = ws.resolved;
    if (wsOutcome !== 'pending' && wsOutcome !== undefined) {
      if (wsOutcome.err !== null && wsOutcome.err !== undefined) {
        throw new TransactionFailedError(signature, wsOutcome.err);
      }
      const confirmed = await statusCheck();
      if (confirmed) return confirmed;
      ws.resolved = 'pending'; // Notification arrived before statuses caught up; keep polling.
    }

    const confirmed = await statusCheck();
    if (confirmed) return confirmed;

    // Blockhash lifetime: expire once height passes the last valid block. Durable nonce
    // transactions pass no `lastValidBlockHeight` and skip this entirely - they stay landable
    // until the nonce advances (i.e. until our own transaction lands).
    if (lastValidBlockHeight !== undefined) {
      const blockHeight = await rpc.getBlockHeight({ commitment: 'confirmed' }).send(sendOptions);
      if (blockHeight > lastValidBlockHeight) {
        // Grace pass: statuses can trail block height; look once more before declaring death.
        const lastChance = await statusCheck();
        if (lastChance) return lastChance;
        throw new TransactionExpiredError(signature, lastValidBlockHeight);
      }
    }

    if (rebroadcast && now() - lastBroadcastAt >= rebroadcastIntervalMs) {
      lastBroadcastAt = now();
      try {
        await rebroadcast();
        rebroadcasts += 1;
        onRebroadcast?.();
      } catch (error) {
        // A failed rebroadcast is not fatal: the original broadcast may still land, and the
        // next tick will try again. Surface it to observability and move on.
        onRebroadcastError?.(error);
      }
    }

    // Sleep until the next poll, or earlier if the WS notification fires.
    const tick = sleep(pollIntervalMs, abortSignal);
    if (wsConfirmation) {
      await Promise.race([tick, wsConfirmation]);
    } else {
      await tick;
    }
  }
}
