import type { Signature } from '@solana/kit';
import { describe, expect, it } from 'vitest';

import { meetsCommitment, watchConfirmation, type ConfirmationRpc } from '../src/confirm';
import { TransactionExpiredError, TransactionFailedError } from '../src/errors';

const SIG =
  'BastionTestSignature1111111111111111111111111111111111111111111111111111111111111111888' as Signature;

type ScriptedStatus = { confirmationStatus: string | null; err: unknown; slot: bigint } | null;

/** A scriptable confirmation RPC: statuses play back one per poll; block height is a function. */
function scriptedRpc(
  statuses: ScriptedStatus[],
  blockHeight: (pollCount: number) => bigint,
): ConfirmationRpc & { polls: () => number } {
  let pollCount = 0;
  return {
    polls: () => pollCount,
    getSignatureStatuses: () => ({
      send: async () => {
        const index = Math.min(pollCount, statuses.length - 1);
        pollCount += 1;
        return { value: [statuses[index] ?? null] };
      },
    }),
    getBlockHeight: () => ({ send: async () => blockHeight(pollCount) }),
  };
}

describe('meetsCommitment', () => {
  it('orders processed < confirmed < finalized', () => {
    expect(meetsCommitment('processed', 'processed')).toBe(true);
    expect(meetsCommitment('processed', 'confirmed')).toBe(false);
    expect(meetsCommitment('confirmed', 'confirmed')).toBe(true);
    expect(meetsCommitment('finalized', 'confirmed')).toBe(true);
    expect(meetsCommitment(undefined, 'processed')).toBe(false);
    expect(meetsCommitment('garbage', 'processed')).toBe(false);
  });
});

describe('watchConfirmation', () => {
  it('resolves once the status reaches the wanted commitment', async () => {
    const rpc = scriptedRpc(
      [
        null,
        { confirmationStatus: 'processed', err: null, slot: 50n },
        { confirmationStatus: 'confirmed', err: null, slot: 50n },
      ],
      () => 10n,
    );
    const outcome = await watchConfirmation({
      rpc,
      signature: SIG,
      lastValidBlockHeight: 1_000n,
      commitment: 'confirmed',
      pollIntervalMs: 5,
    });
    expect(outcome.slot).toBe(50n);
    expect(outcome.confirmationStatus).toBe('confirmed');
  });

  it('throws TransactionFailedError when the transaction landed but failed', async () => {
    const rpc = scriptedRpc(
      [{ confirmationStatus: 'confirmed', err: { InstructionError: [0, 'Custom'] }, slot: 7n }],
      () => 10n,
    );
    await expect(
      watchConfirmation({
        rpc,
        signature: SIG,
        lastValidBlockHeight: 1_000n,
        commitment: 'confirmed',
        pollIntervalMs: 5,
      }),
    ).rejects.toBeInstanceOf(TransactionFailedError);
  });

  it('rebroadcasts on the configured cadence while waiting', async () => {
    let time = 0;
    const rebroadcasts: number[] = [];
    const rpc = scriptedRpc(
      [null, null, null, null, { confirmationStatus: 'confirmed', err: null, slot: 9n }],
      () => 10n,
    );
    const outcome = await watchConfirmation({
      rpc,
      signature: SIG,
      lastValidBlockHeight: 1_000n,
      commitment: 'confirmed',
      pollIntervalMs: 5,
      rebroadcastIntervalMs: 40,
      now: () => {
        time += 25; // each now() call advances; cadence becomes deterministic
        return time;
      },
      rebroadcast: async () => {
        rebroadcasts.push(time);
      },
    });
    expect(outcome.rebroadcasts).toBeGreaterThanOrEqual(1);
    expect(rebroadcasts.length).toBe(outcome.rebroadcasts);
  });

  it('swallows rebroadcast errors and keeps polling', async () => {
    const errors: unknown[] = [];
    const rpc = scriptedRpc(
      [null, null, { confirmationStatus: 'confirmed', err: null, slot: 3n }],
      () => 10n,
    );
    const outcome = await watchConfirmation({
      rpc,
      signature: SIG,
      lastValidBlockHeight: 1_000n,
      commitment: 'confirmed',
      pollIntervalMs: 5,
      rebroadcastIntervalMs: 1,
      rebroadcast: async () => {
        throw new Error('broadcast pipe burst');
      },
      onRebroadcastError: (error) => errors.push(error),
    });
    expect(outcome.confirmationStatus).toBe('confirmed');
    expect(outcome.rebroadcasts).toBe(0);
    expect(errors.length).toBeGreaterThanOrEqual(1);
  });

  it('declares expiry only after the post-expiry grace check', async () => {
    let finalChecks = 0;
    const rpc: ConfirmationRpc = {
      getSignatureStatuses: () => ({
        send: async () => {
          finalChecks += 1;
          return { value: [null] };
        },
      }),
      getBlockHeight: () => ({ send: async () => 2_000n }),
    };
    const error = await watchConfirmation({
      rpc,
      signature: SIG,
      lastValidBlockHeight: 1_000n,
      commitment: 'confirmed',
      pollIntervalMs: 5,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TransactionExpiredError);
    expect((error as TransactionExpiredError).lastValidBlockHeight).toBe(1_000n);
    expect(finalChecks).toBe(2); // the regular poll plus the grace re-check
  });

  it('rescues a transaction that lands exactly at expiry (grace check)', async () => {
    const statuses: ScriptedStatus[] = [
      null,
      { confirmationStatus: 'confirmed', err: null, slot: 42n },
    ];
    let call = 0;
    const rpc: ConfirmationRpc = {
      getSignatureStatuses: () => ({
        send: async () => ({ value: [statuses[Math.min(call++, statuses.length - 1)] ?? null] }),
      }),
      getBlockHeight: () => ({ send: async () => 2_000n }),
    };
    const outcome = await watchConfirmation({
      rpc,
      signature: SIG,
      lastValidBlockHeight: 1_000n,
      commitment: 'confirmed',
      pollIntervalMs: 5,
    });
    expect(outcome.slot).toBe(42n);
  });

  it('uses a WS notification to short-circuit straight to a verification poll', async () => {
    const rpc = scriptedRpc([{ confirmationStatus: 'confirmed', err: null, slot: 5n }], () => 10n);
    const outcome = await watchConfirmation({
      rpc,
      signature: SIG,
      lastValidBlockHeight: 1_000n,
      commitment: 'confirmed',
      pollIntervalMs: 60_000, // polling alone would take a minute...
      wsConfirmation: Promise.resolve({ err: null }), // ...but WS fires instantly
    });
    expect(outcome.slot).toBe(5n);
  });

  it('treats a WS error notification as an on-chain failure', async () => {
    const rpc = scriptedRpc([null], () => 10n);
    await expect(
      watchConfirmation({
        rpc,
        signature: SIG,
        lastValidBlockHeight: 1_000n,
        commitment: 'confirmed',
        pollIntervalMs: 5,
        wsConfirmation: Promise.resolve({ err: { InstructionError: [0, 'Custom'] } }),
      }),
    ).rejects.toBeInstanceOf(TransactionFailedError);
  });

  it('ignores an undefined WS resolution (silent WS failure)', async () => {
    const rpc = scriptedRpc(
      [null, { confirmationStatus: 'confirmed', err: null, slot: 6n }],
      () => 10n,
    );
    const outcome = await watchConfirmation({
      rpc,
      signature: SIG,
      lastValidBlockHeight: 1_000n,
      commitment: 'confirmed',
      pollIntervalMs: 5,
      wsConfirmation: Promise.resolve(undefined),
    });
    expect(outcome.slot).toBe(6n);
  });

  it('aborts cleanly when the signal fires', async () => {
    const controller = new AbortController();
    const rpc = scriptedRpc([null], () => 10n);
    const pending = watchConfirmation({
      rpc,
      signature: SIG,
      lastValidBlockHeight: 1_000n,
      commitment: 'confirmed',
      pollIntervalMs: 50,
      abortSignal: controller.signal,
    });
    setTimeout(() => controller.abort(new Error('caller gave up')), 20);
    await expect(pending).rejects.toThrow('caller gave up');
  });
});
