import type { Address } from '@solana/kit';
import { describe, expect, it } from 'vitest';

import {
  capPriceToLamportBudget,
  clampMicroLamports,
  composeFeeOracles,
  heliusFeeOracle,
  nativeFeeOracle,
  staticFeeOracle,
  type RecentPrioritizationFeesApi,
} from '../src/fees';

function fakeRecentFeesRpc(fees: bigint[]): RecentPrioritizationFeesApi & {
  calls: (readonly Address[] | undefined)[];
} {
  const calls: (readonly Address[] | undefined)[] = [];
  return {
    calls,
    getRecentPrioritizationFees(addresses?: readonly Address[]) {
      calls.push(addresses);
      return {
        send: async () => fees.map((fee, i) => ({ prioritizationFee: fee, slot: BigInt(i) })),
      };
    },
  };
}

describe('staticFeeOracle', () => {
  it('returns the fixed value', async () => {
    expect(await staticFeeOracle(777).estimateMicroLamportsPerCu({})).toBe(777n);
  });
});

describe('heliusFeeOracle', () => {
  it('sends the serialized transaction form with recommended=true by default', async () => {
    const bodies: unknown[] = [];
    const oracle = heliusFeeOracle('http://helius.local', {
      fetchJson: async (_url, body) => {
        bodies.push(body);
        return { result: { priorityFeeEstimate: 4242.4 } };
      },
    });
    const estimate = await oracle.estimateMicroLamportsPerCu({
      serializedTransactionBase64: 'BASE64TX',
    });
    expect(estimate).toBe(4243n); // ceiled
    const body = bodies[0] as {
      method: string;
      params: [{ transaction: string; options: Record<string, unknown> }];
    };
    expect(body.method).toBe('getPriorityFeeEstimate');
    expect(body.params[0].transaction).toBe('BASE64TX');
    expect(body.params[0].options['recommended']).toBe(true);
  });

  it('maps priority levels and uses account keys when no transaction is given', async () => {
    const bodies: unknown[] = [];
    const oracle = heliusFeeOracle('http://helius.local', {
      fetchJson: async (_url, body) => {
        bodies.push(body);
        return { result: { priorityFeeEstimate: 100 } };
      },
    });
    await oracle.estimateMicroLamportsPerCu({
      writableAccounts: ['Acc111' as Address],
      priorityLevel: 'veryHigh',
    });
    const body = bodies[0] as {
      params: [{ accountKeys: string[]; options: Record<string, unknown> }];
    };
    expect(body.params[0].accountKeys).toEqual(['Acc111']);
    expect(body.params[0].options['priorityLevel']).toBe('VeryHigh');
  });

  it('throws on API errors and junk responses', async () => {
    const errorOracle = heliusFeeOracle('http://x', {
      fetchJson: async () => ({ error: { message: 'no key' } }),
    });
    await expect(errorOracle.estimateMicroLamportsPerCu({})).rejects.toThrow(/no key/);
    const junkOracle = heliusFeeOracle('http://x', { fetchJson: async () => ({ result: {} }) });
    await expect(junkOracle.estimateMicroLamportsPerCu({})).rejects.toThrow(/no estimate/);
  });
});

describe('nativeFeeOracle', () => {
  it('computes the default p75 over recent fees', async () => {
    const rpc = fakeRecentFeesRpc([0n, 1_000n, 5_000n, 10_000n, 20_000n]);
    const oracle = nativeFeeOracle(rpc);
    expect(await oracle.estimateMicroLamportsPerCu({})).toBe(10_000n);
  });

  it('maps priority levels to percentiles', async () => {
    const rpc = fakeRecentFeesRpc([0n, 1_000n, 5_000n, 10_000n, 20_000n]);
    const oracle = nativeFeeOracle(rpc);
    expect(await oracle.estimateMicroLamportsPerCu({ priorityLevel: 'min' })).toBe(1n); // floor
    expect(await oracle.estimateMicroLamportsPerCu({ priorityLevel: 'medium' })).toBe(5_000n);
    expect(await oracle.estimateMicroLamportsPerCu({ priorityLevel: 'max' })).toBe(20_000n);
  });

  it('passes writable accounts through and floors empty data', async () => {
    const rpc = fakeRecentFeesRpc([]);
    const oracle = nativeFeeOracle(rpc, { minMicroLamports: 50n });
    const accounts = ['Wri111' as Address];
    expect(await oracle.estimateMicroLamportsPerCu({ writableAccounts: accounts })).toBe(50n);
    expect(rpc.calls[0]).toEqual(accounts);
  });
});

describe('composeFeeOracles', () => {
  it('falls through failed oracles to the first success', async () => {
    const failing = {
      name: 'down',
      estimateMicroLamportsPerCu: () => Promise.reject(new Error('api down')),
    };
    const composed = composeFeeOracles([failing, staticFeeOracle(123)]);
    expect(await composed.estimateMicroLamportsPerCu({})).toBe(123n);
    expect(composed.name).toContain('down');
  });

  it('aggregates all failures when nothing succeeds', async () => {
    const failing = (name: string) => ({
      name,
      estimateMicroLamportsPerCu: () => Promise.reject(new Error(`${name} broke`)),
    });
    const composed = composeFeeOracles([failing('one'), failing('two')]);
    await expect(composed.estimateMicroLamportsPerCu({})).rejects.toThrow(
      /one broke; two: two broke/,
    );
  });

  it('caches estimates per accounts+level within the TTL', async () => {
    let calls = 0;
    let time = 0;
    const counting = {
      name: 'counting',
      estimateMicroLamportsPerCu: () => {
        calls += 1;
        return Promise.resolve(BigInt(calls));
      },
    };
    const composed = composeFeeOracles([counting], { cacheTtlMs: 1_000, now: () => time });
    expect(await composed.estimateMicroLamportsPerCu({})).toBe(1n);
    expect(await composed.estimateMicroLamportsPerCu({})).toBe(1n); // cached
    expect(await composed.estimateMicroLamportsPerCu({ priorityLevel: 'high' })).toBe(2n); // new key
    time = 2_000;
    expect(await composed.estimateMicroLamportsPerCu({})).toBe(3n); // TTL expired
    expect(calls).toBe(3);
  });

  it('rejects empty oracle lists', () => {
    expect(() => composeFeeOracles([])).toThrow();
  });
});

describe('clamps and budgets', () => {
  it('clampMicroLamports applies min and max', () => {
    expect(clampMicroLamports(5n, { min: 10n })).toBe(10n);
    expect(clampMicroLamports(500n, { max: 100n })).toBe(100n);
    expect(clampMicroLamports(50n, { min: 10n, max: 100n })).toBe(50n);
  });

  it('capPriceToLamportBudget keeps total priority fee under the budget', () => {
    // 10_000 microlamports/CU * 1_000_000 CU = 10_000_000_000 micro = 10_000 lamports.
    expect(capPriceToLamportBudget(10_000n, 1_000_000, 10_000n)).toBe(10_000n); // exactly fits
    expect(capPriceToLamportBudget(10_000n, 1_000_000, 1_000n)).toBe(1_000n); // capped
    expect(capPriceToLamportBudget(10_000n, 0, 1n)).toBe(10_000n); // degenerate limit
  });
});
