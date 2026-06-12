/**
 * End-to-end conductor scenarios: real Ed25519 signing, real HTTP, the full pipeline
 * (build -> simulate -> price -> sign -> route -> confirm -> rebroadcast) against the mock
 * cluster under injected failure conditions. This is the heart of the resilience test suite.
 */
import { generateKeyPairSigner, getBase58Encoder } from '@solana/kit';
import { getAddMemoInstruction } from '@solana-program/memo';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createBastion, type Bastion, type BastionConfig } from '../src/bastion';
import {
  MevProtectionUnavailableError,
  TransactionExpiredError,
  TransactionFailedError,
} from '../src/errors';
import type { BastionEvent } from '../src/events';
import { heliusFeeOracle } from '../src/fees';
import { JITO_DONT_FRONT_ADDRESS } from '../src/conductor';
import { createMockCluster, type MockCluster } from '../src/testing';

let cluster: MockCluster;
const FAST: { pollIntervalMs: number; rebroadcastIntervalMs: number } = {
  pollIntervalMs: 25,
  rebroadcastIntervalMs: 60,
};

beforeEach(async () => {
  cluster = await createMockCluster({ endpointCount: 3, slotMs: 20, seed: 1234 });
});
afterEach(async () => {
  await cluster.close();
});

function buildBastion(overrides: Partial<BastionConfig> = {}): {
  bastion: Bastion;
  events: BastionEvent[];
} {
  const events: BastionEvent[] = [];
  const bastion = createBastion({
    endpoints: cluster.urls.map((url, i) => ({ url, label: `rpc-${i}` })),
    strategy: 'primary-with-failover',
    hedging: { enabled: false },
    jito: { url: cluster.jito.url, timeoutMs: 1_000 },
    subscriptions: false,
    onEvent: (event) => events.push(event),
    ...overrides,
  });
  return { bastion, events };
}

async function memoInstructions() {
  const signer = await generateKeyPairSigner();
  return { signer, instructions: [getAddMemoInstruction({ memo: 'bastion e2e' })] };
}

describe('conductor: happy path', () => {
  it('builds, prices, signs, sends, and confirms a transaction', async () => {
    const { bastion, events } = buildBastion();
    const { signer, instructions } = await memoInstructions();
    const result = await bastion.sendTransaction(instructions, { signer, ...FAST });

    expect(result.deliveredVia).toBe('rpc');
    expect(result.signature.length).toBeGreaterThan(40);
    expect(result.slot).toBeGreaterThan(0n);
    expect(result.signings).toBe(1);
    // CU limit: mock simulation reports 5_000 units; margin 1.15 => 5_750.
    expect(result.computeUnitLimit).toBe(5_750);
    // Price: native oracle p75 over mock fees [0, 1k, 5k, 10k, 20k] => 10_000.
    expect(result.computeUnitPriceMicroLamports).toBe(10_000n);
    expect(result.tipLamports).toBeUndefined();

    const ledgerRecord = cluster.ledger.transaction(result.signature);
    expect(ledgerRecord?.landedAtSlot).toBeDefined();
    expect(ledgerRecord?.viaJito).toBe(false);

    const stages = events.flatMap((e) => (e.type === 'tx:stage' ? [e.stage] : []));
    expect(stages).toEqual(
      expect.arrayContaining(['built', 'simulated', 'signed', 'sent', 'confirmed']),
    );
  });

  it('respects explicit CU limit and price overrides (no simulation, no oracle)', async () => {
    const { bastion } = buildBastion();
    const { signer, instructions } = await memoInstructions();
    const result = await bastion.sendTransaction(instructions, {
      signer,
      computeUnitLimit: 123_456,
      computeUnitPriceMicroLamports: 42n,
      ...FAST,
    });
    expect(result.computeUnitLimit).toBe(123_456);
    expect(result.computeUnitPriceMicroLamports).toBe(42n);
    const simulations = cluster.endpoints
      .map((e) => e.stats().byMethod['simulateTransaction'] ?? 0)
      .reduce((a, b) => a + b, 0);
    expect(simulations).toBe(0);
    const feeQueries = cluster.endpoints
      .map((e) => e.stats().byMethod['getRecentPrioritizationFees'] ?? 0)
      .reduce((a, b) => a + b, 0);
    expect(feeQueries).toBe(0);
  });

  it('uses an external fee API (Helius-style) when configured, with clamps applied', async () => {
    const { bastion } = buildBastion({
      fees: {
        oracle: heliusFeeOracle(cluster.urls[0]!),
        maxMicroLamports: 100_000n,
        minMicroLamports: 1n,
      },
    });
    const { signer, instructions } = await memoInstructions();
    const result = await bastion.sendTransaction(instructions, { signer, ...FAST });
    // The mock serves getPriorityFeeEstimate = 12_345.
    expect(result.computeUnitPriceMicroLamports).toBe(12_345n);
  });

  it('caps the priority fee to an absolute lamport budget', async () => {
    const { bastion } = buildBastion();
    const { signer, instructions } = await memoInstructions();
    const result = await bastion.sendTransaction(instructions, {
      signer,
      computeUnitLimit: 1_000_000,
      maxPriorityFeeLamports: 1_000n, // 10_000 micro/CU * 1M CU would be 10_000 lamports
      ...FAST,
    });
    expect(result.computeUnitPriceMicroLamports).toBe(1_000n);
  });
});

describe('conductor: resilience under failure', () => {
  it('lands a transaction the network keeps dropping, via rebroadcast', async () => {
    cluster.ledger.setTransactionPolicy({ landAfterBroadcasts: 3 });
    const { bastion, events } = buildBastion();
    const { signer, instructions } = await memoInstructions();
    const result = await bastion.sendTransaction(instructions, { signer, ...FAST });
    expect(result.rebroadcasts).toBeGreaterThanOrEqual(2);
    expect(cluster.ledger.transaction(result.signature)?.broadcasts).toBeGreaterThanOrEqual(3);
    const stages = events.flatMap((e) => (e.type === 'tx:stage' ? [e.stage] : []));
    expect(stages).toContain('rebroadcast');
  });

  it('confirms even when the send-endpoint dies right after accepting the transaction', async () => {
    const { bastion } = buildBastion();
    const { signer, instructions } = await memoInstructions();
    const pending = bastion.sendTransaction(instructions, { signer, ...FAST });
    // Kill the primary while the conductor is mid-pipeline; polling must fail over.
    setTimeout(() => void cluster.endpoints[0]!.kill(), 30);
    const result = await pending;
    expect(result.slot).toBeGreaterThan(0n);
  });

  it('throws TransactionExpiredError when the lifetime ends before landing', async () => {
    await cluster.close();
    cluster = await createMockCluster({
      endpointCount: 1,
      slotMs: 15,
      validBlockHeightOffset: 4,
      transactionPolicy: { neverLand: true },
    });
    const { bastion } = buildBastion();
    const { signer, instructions } = await memoInstructions();
    const error = await bastion
      .sendTransaction(instructions, { signer, ...FAST })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TransactionExpiredError);
  });

  it('resignOnExpiry rebuilds with a fresh blockhash and lands exactly one transaction', async () => {
    await cluster.close();
    cluster = await createMockCluster({
      endpointCount: 1,
      slotMs: 15,
      validBlockHeightOffset: 4,
      transactionPolicy: { neverLand: true },
    });
    const { bastion } = buildBastion();
    // When the first lifetime dies, heal the network (and widen the lifetime window) so the
    // re-signed transaction lands.
    const firstSignatures: string[] = [];
    bastion.on((event) => {
      if (event.type === 'tx:stage' && event.stage === 'expired') {
        cluster.ledger.setTransactionPolicy({});
        cluster.ledger.setValidBlockHeightOffset(150);
        if (event.signature) firstSignatures.push(event.signature);
      }
    });
    const { signer, instructions } = await memoInstructions();
    const result = await bastion.sendTransaction(instructions, {
      signer,
      resignOnExpiry: true,
      ...FAST,
    });
    expect(result.signings).toBe(2);
    // Exactly-once: the expired signature never landed; the fresh one did.
    expect(firstSignatures.length).toBeGreaterThanOrEqual(1);
    expect(cluster.ledger.transaction(firstSignatures[0]!)?.landedAtSlot).toBeUndefined();
    expect(cluster.ledger.transaction(result.signature)?.landedAtSlot).toBeDefined();
    expect(result.signature).not.toBe(firstSignatures[0]);
  });

  it('surfaces on-chain failures as TransactionFailedError', async () => {
    cluster.ledger.setTransactionPolicy({ failOnChain: true });
    const { bastion } = buildBastion();
    const { signer, instructions } = await memoInstructions();
    const error = await bastion
      .sendTransaction(instructions, { signer, ...FAST })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TransactionFailedError);
    expect((error as TransactionFailedError).transactionError).toBeDefined();
  });

  it('confirmation works with WS acceleration enabled even though no WS server exists', async () => {
    const { bastion } = buildBastion({ subscriptions: true });
    const { signer, instructions } = await memoInstructions();
    const result = await bastion.sendTransaction(instructions, { signer, ...FAST });
    expect(result.slot).toBeGreaterThan(0n); // WS failed silently; polling confirmed.
  });
});

describe('conductor: Jito MEV routing', () => {
  it('delivers via the block engine with a tip instruction', async () => {
    const { bastion, events } = buildBastion();
    const { signer, instructions } = await memoInstructions();
    const result = await bastion.sendTransaction(instructions, {
      signer,
      route: 'jito',
      ...FAST,
    });
    expect(result.deliveredVia).toBe('jito');
    expect(result.tipLamports).toBe(1_000n);
    expect(cluster.ledger.transaction(result.signature)?.viaJito).toBe(true);
    expect(cluster.jito.stats().sendTransactions).toBeGreaterThanOrEqual(1);
    expect(events.some((e) => e.type === 'jito' && e.phase === 'sent')).toBe(true);
  });

  it('falls back to RPC delivery when the block engine is down (policy: deliver)', async () => {
    cluster.jito.setFailure(503);
    const { bastion, events } = buildBastion();
    const { signer, instructions } = await memoInstructions();
    const result = await bastion.sendTransaction(instructions, {
      signer,
      route: 'jito-with-rpc-fallback',
      ...FAST,
    });
    expect(result.deliveredVia).toBe('jito-fallback-rpc');
    expect(cluster.ledger.transaction(result.signature)?.viaJito).toBe(false);
    const fallback = events.find((e) => e.type === 'jito' && e.phase === 'fallback');
    expect(fallback).toBeDefined();
  });

  it('fails closed under mev-strict policy when the block engine is down', async () => {
    cluster.jito.setFailure(503);
    const { bastion } = buildBastion();
    const { signer, instructions } = await memoInstructions();
    const error = await bastion
      .sendTransaction(instructions, { signer, route: 'jito', ...FAST })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MevProtectionUnavailableError);
    expect(cluster.ledger.transactionCount()).toBe(0); // nothing leaked over RPC
  });

  it('falls back when the block engine hangs (timeout)', async () => {
    cluster.jito.setFailure('hang');
    const { bastion } = buildBastion({ jito: { url: cluster.jito.url, timeoutMs: 150 } });
    const { signer, instructions } = await memoInstructions();
    const result = await bastion.sendTransaction(instructions, {
      signer,
      route: 'jito-with-rpc-fallback',
      ...FAST,
    });
    expect(result.deliveredVia).toBe('jito-fallback-rpc');
  });

  it('supports revert protection (bundleOnly) and dontFront guards', async () => {
    const { bastion } = buildBastion();
    const { signer, instructions } = await memoInstructions();
    const result = await bastion.sendTransaction(instructions, {
      signer,
      route: 'jito',
      revertProtection: true,
      dontFront: true,
      tipLamports: 5_000n,
      ...FAST,
    });
    expect(result.tipLamports).toBe(5_000n);
    expect(cluster.jito.stats().bundleOnlySends).toBe(1);
    // The dontFront account's 32 raw bytes must appear in the wire transaction's static keys.
    const wire = cluster.jito.lastTransactionBase64();
    expect(wire).toBeDefined();
    const wireBytes = Buffer.from(wire!, 'base64');
    const dontFrontBytes = Buffer.from(getBase58Encoder().encode(JITO_DONT_FRONT_ADDRESS));
    expect(dontFrontBytes.length).toBe(32);
    expect(wireBytes.indexOf(dontFrontBytes)).toBeGreaterThan(0);
  });

  it('enforces the Jito minimum tip', async () => {
    const { bastion } = buildBastion();
    const { signer, instructions } = await memoInstructions();
    const result = await bastion.sendTransaction(instructions, {
      signer,
      route: 'jito',
      tipLamports: 1n, // below the 1000 lamport minimum
      ...FAST,
    });
    expect(result.tipLamports).toBe(1_000n);
  });

  it('throws a config error when a Jito route is requested but Jito is disabled', async () => {
    const { bastion } = buildBastion({ jito: false });
    const { signer, instructions } = await memoInstructions();
    await expect(
      bastion.sendTransaction(instructions, { signer, route: 'jito', ...FAST }),
    ).rejects.toBeInstanceOf(MevProtectionUnavailableError);
  });

  it('mev-strict rebroadcasts travel through Jito only, never RPC', async () => {
    cluster.ledger.setTransactionPolicy({ landAfterBroadcasts: 3 });
    const { bastion } = buildBastion();
    const { signer, instructions } = await memoInstructions();
    const result = await bastion.sendTransaction(instructions, {
      signer,
      route: 'jito',
      ...FAST,
    });
    expect(result.rebroadcasts).toBeGreaterThanOrEqual(2);
    expect(cluster.jito.stats().sendTransactions).toBeGreaterThanOrEqual(3);
    // The mock RPC endpoints saw zero sendTransaction calls.
    const rpcSends = cluster.endpoints
      .map((e) => e.stats().byMethod['sendTransaction'] ?? 0)
      .reduce((a, b) => a + b, 0);
    expect(rpcSends).toBe(0);
    expect(cluster.ledger.transaction(result.signature)?.viaJito).toBe(true);
  });

  it('reports rebroadcast failures via events and still lands when the path heals', async () => {
    cluster.ledger.setTransactionPolicy({ landAfterBroadcasts: 2 });
    const { bastion, events } = buildBastion();
    const { signer, instructions } = await memoInstructions();
    // First rebroadcast attempt fails (engine down), then the engine heals.
    let failedOnce = false;
    bastion.on((event) => {
      if (event.type === 'tx:stage' && event.stage === 'sent' && !failedOnce) {
        failedOnce = true;
        cluster.jito.setFailure(503);
        setTimeout(() => cluster.jito.setFailure(null), 150);
      }
    });
    const result = await bastion.sendTransaction(instructions, {
      signer,
      route: 'jito',
      ...FAST,
    });
    expect(result.slot).toBeGreaterThan(0n);
    const rebroadcastFailures = events.filter(
      (e) => e.type === 'tx:stage' && e.stage === 'rebroadcast' && e.detail?.startsWith('failed'),
    );
    expect(rebroadcastFailures.length).toBeGreaterThanOrEqual(1);
  });

  it("tipLamports: 'auto' uses the live tip floor", async () => {
    const { bastion } = buildBastion({
      jito: {
        url: cluster.jito.url,
        tipFloorUrl: `${cluster.jito.url}/api/v1/bundles/tip_floor`,
      },
    });
    const { signer, instructions } = await memoInstructions();
    const result = await bastion.sendTransaction(instructions, {
      signer,
      route: 'jito',
      tipLamports: 'auto',
      ...FAST,
    });
    expect(result.tipLamports).toBe(3_000n); // p50 from the mock tip floor
  });
});
