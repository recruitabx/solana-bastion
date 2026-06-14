import { afterEach, describe, expect, it } from 'vitest';

import {
  createMockCluster,
  signatureOfWireTransactionBase64,
  type MockCluster,
} from '../src/testing';

let cluster: MockCluster | undefined;
afterEach(async () => {
  await cluster?.close();
  cluster = undefined;
});

async function rpcCall(url: string, method: string, params: unknown[] = []): Promise<unknown> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 1, jsonrpc: '2.0', method, params }),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

describe('createMockCluster', () => {
  it('serves coherent chain state across endpoints', async () => {
    cluster = await createMockCluster({ endpointCount: 2, slotMs: 0 });
    const [a, b] = cluster.urls;
    const blockhash = (await rpcCall(a!, 'getLatestBlockhash')) as {
      result: {
        context: { slot: number };
        value: { blockhash: string; lastValidBlockHeight: number };
      };
    };
    expect(blockhash.result.value.blockhash).toMatch(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
    expect(blockhash.result.value.lastValidBlockHeight).toBeGreaterThan(0);
    const slotA = (await rpcCall(a!, 'getSlot')) as { result: number };
    const slotB = (await rpcCall(b!, 'getSlot')) as { result: number };
    expect(slotA.result).toBe(slotB.result);
    cluster.ledger.advanceSlots(5);
    const slotA2 = (await rpcCall(a!, 'getSlot')) as { result: number };
    expect(slotA2.result).toBe(slotA.result + 5);
  });

  it('rotates the blockhash as slots advance', async () => {
    cluster = await createMockCluster({ endpointCount: 1, slotMs: 0, blockhashRotateSlots: 10 });
    const before = cluster.ledger.currentBlockhash();
    cluster.ledger.advanceSlots(10);
    expect(cluster.ledger.currentBlockhash()).not.toBe(before);
  });

  it('lands broadcast transactions per policy and reports statuses', async () => {
    cluster = await createMockCluster({
      endpointCount: 1,
      slotMs: 0,
      transactionPolicy: { landAfterBroadcasts: 2, finalizeAfterSlots: 4 },
    });
    const url = cluster.urls[0]!;
    // A minimal fake wire tx: 1 signature (64 bytes) + 1 byte of message.
    const wire = Buffer.concat([Buffer.from([1]), Buffer.alloc(64, 7), Buffer.from([0])]).toString(
      'base64',
    );
    const send = (await rpcCall(url, 'sendTransaction', [wire, { encoding: 'base64' }])) as {
      result: string;
    };
    const signature = send.result;
    expect(signature).toBe(signatureOfWireTransactionBase64(wire));

    // One broadcast is not enough under this policy.
    cluster.ledger.advanceSlots(2);
    let statuses = (await rpcCall(url, 'getSignatureStatuses', [[signature]])) as {
      result: { value: ({ confirmationStatus: string } | null)[] };
    };
    expect(statuses.result.value[0]).toBeNull();

    // Rebroadcast; now it lands on the next tick and progresses to finalized.
    await rpcCall(url, 'sendTransaction', [wire, { encoding: 'base64' }]);
    cluster.ledger.advanceSlots(1);
    statuses = (await rpcCall(url, 'getSignatureStatuses', [[signature]])) as never;
    expect(statuses.result.value[0]?.confirmationStatus).toBe('processed');
    cluster.ledger.advanceSlots(4);
    statuses = (await rpcCall(url, 'getSignatureStatuses', [[signature]])) as never;
    expect(statuses.result.value[0]?.confirmationStatus).toBe('finalized');
    expect(cluster.ledger.transaction(signature)?.broadcasts).toBe(2);
  });

  it('injects rate limits with Retry-After deterministically', async () => {
    cluster = await createMockCluster({ endpointCount: 1, slotMs: 0 });
    cluster.endpoints[0]!.setFaults({ rateLimit: { every: 2, retryAfterMs: 3_000 } });
    const url = cluster.urls[0]!;
    await rpcCall(url, 'getSlot');
    const limited = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 1, jsonrpc: '2.0', method: 'getSlot', params: [] }),
    });
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('3');
    expect(cluster.endpoints[0]!.stats().rejected429).toBe(1);
  });

  it('injects slot lag per endpoint', async () => {
    cluster = await createMockCluster({ endpointCount: 2, slotMs: 0 });
    cluster.endpoints[1]!.setFaults({ slotLag: 50 });
    const [fresh, laggy] = cluster.urls;
    const freshSlot = (await rpcCall(fresh!, 'getSlot')) as { result: number };
    const laggySlot = (await rpcCall(laggy!, 'getSlot')) as { result: number };
    expect(freshSlot.result - laggySlot.result).toBe(50);
    const health = (await rpcCall(laggy!, 'getHealth')) as { error: { code: number } };
    expect(health.error.code).toBe(-32005);
  });

  it('injects method-scoped RPC errors and drops', async () => {
    cluster = await createMockCluster({ endpointCount: 1, slotMs: 0 });
    cluster.endpoints[0]!.setFaults({ rpcErrorOnMethods: { getSlot: -32005 } });
    const url = cluster.urls[0]!;
    const errored = (await rpcCall(url, 'getSlot')) as { error: { code: number } };
    expect(errored.error.code).toBe(-32005);
    // Other methods unaffected.
    const version = (await rpcCall(url, 'getVersion')) as { result: { 'solana-core': string } };
    expect(version.result['solana-core']).toBeDefined();

    cluster.endpoints[0]!.setFaults({ dropRate: 1 });
    await expect(rpcCall(url, 'getSlot')).rejects.toThrow();
    expect(cluster.endpoints[0]!.stats().dropped).toBe(1);
  });

  it('kill() refuses connections until restore()', async () => {
    cluster = await createMockCluster({ endpointCount: 1, slotMs: 0 });
    const endpoint = cluster.endpoints[0]!;
    const urlBefore = endpoint.url;
    await endpoint.kill();
    await expect(rpcCall(urlBefore, 'getSlot')).rejects.toThrow();
    await endpoint.restore();
    const revived = (await rpcCall(endpoint.url, 'getSlot')) as { result: number };
    expect(revived.result).toBeGreaterThan(0);
  });

  it('mock Jito accepts sends, tracks bundleOnly, and serves tip accounts', async () => {
    cluster = await createMockCluster({ endpointCount: 1, slotMs: 0 });
    const tipAccounts = (await rpcCall(`${cluster.jito.url}/api/v1/bundles`, 'getTipAccounts')) as {
      result: string[];
    };
    expect(tipAccounts.result).toHaveLength(8);
    expect(cluster.jito.tipAccounts).toEqual(tipAccounts.result);

    const wire = Buffer.concat([Buffer.from([1]), Buffer.alloc(64, 9), Buffer.from([0])]).toString(
      'base64',
    );
    const sent = (await rpcCall(
      `${cluster.jito.url}/api/v1/transactions?bundleOnly=true`,
      'sendTransaction',
      [wire, { encoding: 'base64' }],
    )) as { result: string };
    cluster.ledger.advanceSlots(1);
    expect(cluster.ledger.transaction(sent.result)?.viaJito).toBe(true);
    expect(cluster.jito.stats()).toEqual({ sendTransactions: 1, bundleOnlySends: 1 });

    cluster.jito.setFailure(503);
    const failed = await fetch(`${cluster.jito.url}/api/v1/transactions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 1, jsonrpc: '2.0', method: 'sendTransaction', params: [wire] }),
    });
    expect(failed.status).toBe(503);
  });

  it('rejects malformed wire transactions', () => {
    expect(() => signatureOfWireTransactionBase64(Buffer.from([0]).toString('base64'))).toThrow();
  });
});
