import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { HttpResponseError } from '../src/http';
import { JITO_BLOCK_ENGINE_URLS, JITO_MIN_TIP_LAMPORTS, JitoSender } from '../src/jito';
import { createMockCluster, createSeededRandom, type MockCluster } from '../src/testing';

let cluster: MockCluster;
beforeEach(async () => {
  cluster = await createMockCluster({ endpointCount: 1, slotMs: 0 });
});
afterEach(async () => {
  await cluster.close();
});

const FAKE_WIRE = Buffer.concat([
  Buffer.from([1]),
  Buffer.alloc(64, 5),
  Buffer.from([0]),
]).toString('base64');

describe('JitoSender', () => {
  it('defaults to the global block engine URL and exposes regional ones', () => {
    expect(new JitoSender().url).toBe(JITO_BLOCK_ENGINE_URLS.global);
    expect(new JitoSender({ region: 'frankfurt' }).url).toContain('frankfurt');
    expect(new JitoSender({ url: 'http://127.0.0.1:9' }).url).toBe('http://127.0.0.1:9');
  });

  it('fetches tip accounts once and caches them', async () => {
    const sender = new JitoSender({ url: cluster.jito.url });
    const first = await sender.getTipAccounts();
    const second = await sender.getTipAccounts();
    expect(first).toHaveLength(8);
    expect(second).toBe(first); // same array identity = served from cache
    expect([...first]).toEqual([...cluster.jito.tipAccounts]);
  });

  it('picks tip accounts at random (seeded) from the fetched set', async () => {
    const sender = new JitoSender({ url: cluster.jito.url, random: createSeededRandom(99) });
    const picks = new Set<string>();
    for (let i = 0; i < 16; i++) picks.add(await sender.pickTipAccount());
    expect(picks.size).toBeGreaterThan(1); // spreads across accounts
    for (const pick of picks) expect(cluster.jito.tipAccounts).toContain(pick);
  });

  it('sends base64 transactions and registers them with the block engine', async () => {
    const sender = new JitoSender({ url: cluster.jito.url });
    const signature = await sender.sendTransaction(FAKE_WIRE);
    cluster.ledger.advanceSlots(1);
    expect(cluster.ledger.transaction(signature)?.viaJito).toBe(true);
    expect(cluster.jito.stats().sendTransactions).toBe(1);
  });

  it('routes revert-protected sends through bundleOnly', async () => {
    const sender = new JitoSender({ url: cluster.jito.url });
    await sender.sendTransaction(FAKE_WIRE, { revertProtection: true });
    expect(cluster.jito.stats().bundleOnlySends).toBe(1);
  });

  it('propagates HTTP failures (the conductor decides on fallback)', async () => {
    cluster.jito.setFailure(429);
    const sender = new JitoSender({ url: cluster.jito.url });
    await expect(sender.sendTransaction(FAKE_WIRE)).rejects.toBeInstanceOf(HttpResponseError);
  });

  it('times out hung block engine calls', async () => {
    cluster.jito.setFailure('hang');
    const sender = new JitoSender({ url: cluster.jito.url, timeoutMs: 100 });
    await expect(sender.sendTransaction(FAKE_WIRE)).rejects.toThrow();
  });

  it('surfaces block engine JSON-RPC rejections as errors', async () => {
    const sender = new JitoSender({ url: cluster.jito.url });
    await expect(sender.sendTransaction('not-a-transaction')).rejects.toThrow(/rejected/);
  });

  it('falls back to the minimum tip when the tip floor API is unreachable', async () => {
    const sender = new JitoSender({
      url: cluster.jito.url,
      tipFloorUrl: 'http://127.0.0.1:1/api/v1/bundles/tip_floor', // nothing listens here
      timeoutMs: 200,
    });
    expect(await sender.tipFloorLamports()).toBe(JITO_MIN_TIP_LAMPORTS);
  });

  it('reads the p50 tip floor and caches it', async () => {
    const sender = new JitoSender({
      url: cluster.jito.url,
      tipFloorUrl: `${cluster.jito.url}/api/v1/bundles/tip_floor`,
    });
    // Mock serves landed_tips_50th_percentile = 3e-6 SOL = 3000 lamports.
    expect(await sender.tipFloorLamports()).toBe(3_000n);
    expect(await sender.tipFloorLamports()).toBe(3_000n); // cached path
  });

  it('raises a config error when tip accounts cannot be fetched', async () => {
    // Point the sender at a regular RPC endpoint: getTipAccounts is not a method there.
    const sender = new JitoSender({ url: cluster.urls[0]! });
    await expect(sender.getTipAccounts()).rejects.toThrow(/tip account/i);
  });
});
