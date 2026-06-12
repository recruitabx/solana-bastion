/**
 * Integration: the resilient transport + a REAL kit RPC client over real HTTP against the mock
 * cluster. This exercises the entire network stack (fetch, bigint-safe parsing, kit's API layer)
 * under injected faults.
 */
import { createSolanaRpcFromTransport } from '@solana/kit';
import { afterEach, describe, expect, it } from 'vitest';

import { RateLimitedError } from '../src/errors';
import { createEventBus, type BastionEvent } from '../src/events';
import { EndpointPool } from '../src/pool';
import { createBastionTransport } from '../src/transport';
import { createMockCluster, createSeededRandom, type MockCluster } from '../src/testing';

let cluster: MockCluster | undefined;
afterEach(async () => {
  await cluster?.close();
  cluster = undefined;
});

function buildRpc(urls: readonly string[], options: { hedging?: boolean } = {}) {
  const bus = createEventBus();
  const events: BastionEvent[] = [];
  bus.on((event) => events.push(event));
  const pool = new EndpointPool({
    endpoints: urls.map((url, i) => ({ url, label: `rpc-${i}` })),
    bus,
    strategy: 'primary-with-failover',
  });
  const transport = createBastionTransport({
    pool,
    bus,
    retry: { maxAttempts: 4, perAttemptTimeoutMs: 1_000, overallDeadlineMs: 8_000 },
    hedging: { enabled: options.hedging ?? false, delayMs: 100 },
  });
  return { rpc: createSolanaRpcFromTransport(transport), pool, events };
}

describe('kit RPC over the bastion transport (real HTTP)', () => {
  it('serves typed reads with bigint slots', async () => {
    cluster = await createMockCluster({ endpointCount: 2, slotMs: 0 });
    const { rpc } = buildRpc(cluster.urls);
    const slot = await rpc.getSlot().send();
    expect(typeof slot).toBe('bigint');
    expect(slot).toBeGreaterThan(0n);
    const { value } = await rpc.getLatestBlockhash().send();
    expect(value.blockhash.length).toBeGreaterThanOrEqual(32);
    expect(typeof value.lastValidBlockHeight).toBe('bigint');
  });

  it('survives the primary endpoint dying mid-stream with zero caller-visible errors', async () => {
    cluster = await createMockCluster({ endpointCount: 3, slotMs: 0 });
    const { rpc, pool } = buildRpc(cluster.urls);
    expect(await rpc.getSlot().send()).toBeGreaterThan(0n);
    await cluster.endpoints[0]!.kill();
    for (let i = 0; i < 5; i++) {
      expect(await rpc.getSlot().send()).toBeGreaterThan(0n);
    }
    // The dead endpoint's breaker opened after repeated connection failures.
    const snapshot = pool.snapshot();
    expect(snapshot.endpoints[0]!.state).not.toBe('healthy');
    // And the cluster recovers once the endpoint comes back.
    await cluster.endpoints[0]!.restore();
    expect(await rpc.getSlot().send()).toBeGreaterThan(0n);
  });

  it('rides out a 30% drop + latency jitter fault profile', async () => {
    cluster = await createMockCluster({
      endpointCount: 3,
      slotMs: 0,
      faults: [
        { dropRate: 0.3, latency: { baseMs: 20, jitterMs: 15 } },
        { dropRate: 0.3, latency: { baseMs: 20, jitterMs: 15 } },
        { latency: { baseMs: 5 } },
      ],
    });
    const { rpc } = buildRpc(cluster.urls, { hedging: true });
    for (let i = 0; i < 20; i++) {
      expect(await rpc.getSlot().send()).toBeGreaterThan(0n);
    }
  });

  it('honors Retry-After cooldowns instead of hammering a rate-limited endpoint', async () => {
    cluster = await createMockCluster({ endpointCount: 2, slotMs: 0 });
    cluster.endpoints[0]!.setFaults({ rateLimit: { every: 1, retryAfterMs: 60_000 } });
    const { rpc } = buildRpc(cluster.urls);
    for (let i = 0; i < 6; i++) await rpc.getSlot().send();
    // Endpoint 0 went into cooldown after its first 429; it must not be hit again.
    expect(cluster.endpoints[0]!.stats().requests).toBe(1);
    expect(cluster.endpoints[1]!.stats().requests).toBe(6);
  });

  it('throws a typed RateLimitedError when the whole pool is cooling down', async () => {
    cluster = await createMockCluster({ endpointCount: 2, slotMs: 0 });
    cluster.endpoints[0]!.setFaults({ rateLimit: { every: 1, retryAfterMs: 60_000 } });
    cluster.endpoints[1]!.setFaults({ rateLimit: { every: 1, retryAfterMs: 60_000 } });
    const bus = createEventBus();
    const pool = new EndpointPool({ endpoints: cluster.urls.map((url) => ({ url })), bus });
    const transport = createBastionTransport({
      pool,
      bus,
      retry: { maxAttempts: 3, perAttemptTimeoutMs: 500, overallDeadlineMs: 1_500 },
      hedging: { enabled: false },
    });
    const rpc = createSolanaRpcFromTransport(transport);
    const error = await rpc
      .getSlot()
      .send()
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RateLimitedError);
    expect((error as RateLimitedError).retryAfterMs).toBeGreaterThan(0);
  });

  it('routes reads away from a fast-but-stale endpoint once lag is observed', async () => {
    cluster = await createMockCluster({ endpointCount: 2, slotMs: 0 });
    cluster.endpoints[0]!.setFaults({ slotLag: 80 });
    const bus = createEventBus();
    const pool = new EndpointPool({
      endpoints: cluster.urls.map((url, i) => ({ url, label: `rpc-${i}` })),
      bus,
      strategy: 'weighted-health',
      random: createSeededRandom(7),
    });
    const transport = createBastionTransport({ pool, bus, hedging: { enabled: false } });
    const rpc = createSolanaRpcFromTransport(transport);
    // Touch both endpoints so the pool learns both slots (context.slot is captured passively).
    for (let i = 0; i < 8; i++) await rpc.getLatestBlockhash().send();
    const snapshot = pool.snapshot();
    const stale = snapshot.endpoints[0]!;
    const fresh = snapshot.endpoints[1]!;
    expect(stale.slotLag).toBeGreaterThan(50n);
    expect(stale.score).toBeLessThan(fresh.score);
    // From here on, selection should overwhelmingly prefer the fresh endpoint.
    const before = cluster.endpoints[1]!.stats().requests;
    for (let i = 0; i < 10; i++) await rpc.getSlot().send();
    const after = cluster.endpoints[1]!.stats().requests;
    expect(after - before).toBeGreaterThanOrEqual(8);
  });

  it('handles batch payloads through the resilient transport', async () => {
    cluster = await createMockCluster({ endpointCount: 1, slotMs: 0 });
    const bus = createEventBus();
    const pool = new EndpointPool({ endpoints: [cluster.urls[0]!], bus });
    const transport = createBastionTransport({ pool, bus });
    const batch = await transport<{ result: unknown }[]>({
      payload: [
        { id: 1, jsonrpc: '2.0', method: 'getSlot', params: [] },
        { id: 2, jsonrpc: '2.0', method: 'getBlockHeight', params: [] },
      ],
    });
    expect(batch).toHaveLength(2);
  });
});
