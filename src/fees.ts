/**
 * Dynamic priority fee oracles.
 *
 * A {@link FeeOracle} answers one question: how many microlamports per compute unit should this
 * transaction bid right now? Oracles are composable: `composeFeeOracles(helius, native, static)`
 * tries each in order, so an external API outage degrades to on-chain percentile data instead
 * of failing the send. The conductor clamps whatever the oracle answers (see
 * {@link clampMicroLamports}) so a misbehaving fee source can never set an absurd bid.
 */
import type { Address } from '@solana/kit';

export type PriorityLevel = 'min' | 'low' | 'medium' | 'high' | 'veryHigh' | 'max';

export type FeeEstimateRequest = Readonly<{
  /** Fully-signed or unsigned serialized transaction, base64. Most accurate when provided. */
  serializedTransactionBase64?: string;
  /** Writable accounts touched by the transaction (used by account-based estimation). */
  writableAccounts?: readonly Address[];
  priorityLevel?: PriorityLevel;
  abortSignal?: AbortSignal;
}>;

export type FeeOracle = Readonly<{
  name: string;
  /** Returns the recommended price in microlamports per compute unit. */
  estimateMicroLamportsPerCu(request: FeeEstimateRequest): Promise<bigint>;
}>;

/** A fixed bid; also the terminal fallback so sends never fail on fee estimation alone. */
export function staticFeeOracle(microLamportsPerCu: bigint | number): FeeOracle {
  const value = BigInt(microLamportsPerCu);
  return {
    name: 'static',
    estimateMicroLamportsPerCu: () => Promise.resolve(value),
  };
}

const HELIUS_LEVELS: Record<PriorityLevel, string> = {
  min: 'Min',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  veryHigh: 'VeryHigh',
  max: 'UnsafeMax',
};

type FetchJson = (url: string, body: unknown, abortSignal?: AbortSignal) => Promise<unknown>;

const defaultFetchJson: FetchJson = async (url, body, abortSignal) => {
  const init: RequestInit = {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  };
  if (abortSignal) init.signal = abortSignal;
  const response = await fetch(url, init);
  if (!response.ok) throw new Error(`Fee API HTTP ${response.status}`);
  return response.json();
};

/**
 * Helius Priority Fee API oracle (`getPriorityFeeEstimate`).
 *
 * When a serialized transaction is provided it is used directly (most accurate); otherwise the
 * writable account keys are sent. Without an explicit `priorityLevel`, asks for the Helius
 * `recommended` value, which is their congestion-aware default.
 *
 * Works against `https://mainnet.helius-rpc.com/?api-key=...` or any endpoint implementing the
 * same method (QuickNode and Triton expose compatible estimators behind different names; adapt
 * with a custom oracle if needed).
 */
export function heliusFeeOracle(
  url: string,
  options: Readonly<{ fetchJson?: FetchJson }> = {},
): FeeOracle {
  const fetchJson = options.fetchJson ?? defaultFetchJson;
  return {
    name: 'helius',
    async estimateMicroLamportsPerCu(request) {
      const params =
        request.serializedTransactionBase64 !== undefined
          ? {
              transaction: request.serializedTransactionBase64,
              options: {
                transactionEncoding: 'base64',
                ...(request.priorityLevel
                  ? { priorityLevel: HELIUS_LEVELS[request.priorityLevel] }
                  : { recommended: true }),
              },
            }
          : {
              accountKeys: (request.writableAccounts ?? []).map(String),
              options: request.priorityLevel
                ? { priorityLevel: HELIUS_LEVELS[request.priorityLevel] }
                : { recommended: true },
            };
      const response = (await fetchJson(
        url,
        { id: 'bastion-fees', jsonrpc: '2.0', method: 'getPriorityFeeEstimate', params: [params] },
        request.abortSignal,
      )) as { error?: { message?: string }; result?: { priorityFeeEstimate?: number } };
      if (response.error) {
        throw new Error(`getPriorityFeeEstimate failed: ${response.error.message ?? 'unknown'}`);
      }
      const estimate = response.result?.priorityFeeEstimate;
      if (typeof estimate !== 'number' || !Number.isFinite(estimate)) {
        throw new Error('getPriorityFeeEstimate returned no estimate');
      }
      return BigInt(Math.ceil(estimate));
    },
  };
}

/** The subset of the kit RPC surface the native oracle needs (keeps it easy to mock). */
export type RecentPrioritizationFeesApi = Readonly<{
  getRecentPrioritizationFees(addresses?: readonly Address[]): {
    send(options?: {
      abortSignal?: AbortSignal;
    }): Promise<readonly Readonly<{ prioritizationFee: bigint; slot: bigint }>[]>;
  };
}>;

const NATIVE_LEVEL_PERCENTILES: Record<PriorityLevel, number> = {
  min: 0,
  low: 0.25,
  medium: 0.5,
  high: 0.75,
  veryHigh: 0.95,
  max: 1,
};

/**
 * Provider-independent oracle over the native `getRecentPrioritizationFees` RPC method:
 * a percentile (default p75) of the fees paid in recent slots that touched the same writable
 * accounts. Works on every Solana RPC; no API key, no external dependency.
 */
export function nativeFeeOracle(
  rpc: RecentPrioritizationFeesApi,
  options: Readonly<{ percentile?: number; minMicroLamports?: bigint }> = {},
): FeeOracle {
  const defaultPercentile = options.percentile ?? 0.75;
  const floor = options.minMicroLamports ?? 1n;
  return {
    name: 'native',
    async estimateMicroLamportsPerCu(request) {
      const sendOptions = request.abortSignal ? { abortSignal: request.abortSignal } : undefined;
      const fees = await rpc
        .getRecentPrioritizationFees(
          request.writableAccounts?.length ? request.writableAccounts : undefined,
        )
        .send(sendOptions);
      if (fees.length === 0) return floor;
      const sorted = fees.map((f) => f.prioritizationFee).sort((a, b) => (a < b ? -1 : 1));
      const percentile = request.priorityLevel
        ? NATIVE_LEVEL_PERCENTILES[request.priorityLevel]
        : defaultPercentile;
      const index = Math.min(sorted.length - 1, Math.floor(percentile * sorted.length));
      const picked = sorted[index]!;
      return picked > floor ? picked : floor;
    },
  };
}

/**
 * Tries oracles in order, returning the first successful estimate. Failures are remembered in
 * `lastErrors` on the thrown error only if ALL oracles fail. A short TTL cache (default 3s)
 * prevents hammering fee APIs when sending bursts of transactions.
 */
export function composeFeeOracles(
  oracles: readonly FeeOracle[],
  options: Readonly<{ cacheTtlMs?: number; now?: () => number }> = {},
): FeeOracle {
  if (oracles.length === 0) throw new Error('composeFeeOracles requires at least one oracle');
  const ttl = options.cacheTtlMs ?? 3_000;
  const now = options.now ?? Date.now;
  const cache = new Map<string, { at: number; value: bigint }>();

  return {
    name: `compose(${oracles.map((o) => o.name).join(' -> ')})`,
    async estimateMicroLamportsPerCu(request) {
      const cacheKey = JSON.stringify([
        request.priorityLevel ?? 'recommended',
        // Cache by accounts, not by full transaction: same accounts => same market.
        [...(request.writableAccounts ?? [])].sort(),
      ]);
      const hit = cache.get(cacheKey);
      if (hit && now() - hit.at < ttl) return hit.value;

      const failures: string[] = [];
      for (const oracle of oracles) {
        try {
          const value = await oracle.estimateMicroLamportsPerCu(request);
          cache.set(cacheKey, { at: now(), value });
          return value;
        } catch (error) {
          failures.push(
            `${oracle.name}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      throw new Error(`All fee oracles failed: ${failures.join('; ')}`);
    },
  };
}

/** Applies the conductor's safety clamps to an oracle answer. */
export function clampMicroLamports(
  value: bigint,
  clamps: Readonly<{ min?: bigint; max?: bigint }>,
): bigint {
  let result = value;
  if (clamps.min !== undefined && result < clamps.min) result = clamps.min;
  if (clamps.max !== undefined && result > clamps.max) result = clamps.max;
  return result;
}

/**
 * Enforces an absolute lamport budget for the priority fee of one transaction:
 * price (microlamports/CU) x CU limit / 1e6 <= budget. Returns the highest price that fits.
 */
export function capPriceToLamportBudget(
  microLamportsPerCu: bigint,
  computeUnitLimit: number,
  maxLamports: bigint,
): bigint {
  if (computeUnitLimit <= 0) return microLamportsPerCu;
  const totalLamports = (microLamportsPerCu * BigInt(computeUnitLimit)) / 1_000_000n;
  if (totalLamports <= maxLamports) return microLamportsPerCu;
  return (maxLamports * 1_000_000n) / BigInt(computeUnitLimit);
}
