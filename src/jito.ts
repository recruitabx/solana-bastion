/**
 * Jito block engine routing: MEV-protected transaction delivery.
 *
 * Jito's `sendTransaction` endpoint is a proxy that forwards the transaction directly to the
 * current Jito-Solana leader with MEV protection, in exchange for a tip (a plain SOL transfer
 * to one of 8 well-known tip accounts, minimum 1000 lamports). Bastion appends the tip
 * instruction, sends through the block engine, and (per policy) falls back to regular RPC
 * broadcast when the block engine is unavailable.
 */
import type { Address, RpcTransport } from '@solana/kit';

import { BastionConfigError } from './errors';
import { createEndpointTransport, type FetchLike } from './http';

export type JitoRegion = 'global' | 'amsterdam' | 'frankfurt' | 'london' | 'ny' | 'slc' | 'tokyo';

/** Block engine base URLs (mainnet). The global endpoint geo-routes to the nearest region. */
export const JITO_BLOCK_ENGINE_URLS: Record<JitoRegion, string> = {
  global: 'https://mainnet.block-engine.jito.wtf',
  amsterdam: 'https://amsterdam.mainnet.block-engine.jito.wtf',
  frankfurt: 'https://frankfurt.mainnet.block-engine.jito.wtf',
  london: 'https://london.mainnet.block-engine.jito.wtf',
  ny: 'https://ny.mainnet.block-engine.jito.wtf',
  slc: 'https://slc.mainnet.block-engine.jito.wtf',
  tokyo: 'https://tokyo.mainnet.block-engine.jito.wtf',
};

/** Jito's enforced minimum tip, in lamports. */
export const JITO_MIN_TIP_LAMPORTS = 1_000n;

/** Where Jito publishes rolling tip percentile data, used by `tipLamports: 'auto'`. */
export const JITO_TIP_FLOOR_URL = 'https://bundles.jito.wtf/api/v1/bundles/tip_floor';

export type JitoSenderConfig = Readonly<{
  /** Block engine base URL. Defaults to the region's well-known URL. */
  url?: string;
  region?: JitoRegion;
  /** Timeout for block engine calls; failures beyond this trigger the fallback policy. */
  timeoutMs?: number;
  /** Override the tip floor endpoint (used by tests). */
  tipFloorUrl?: string;
  fetchImpl?: FetchLike;
  random?: () => number;
}>;

type JsonRpcEnvelope<T> = { error?: { code: number; message: string }; result?: T };

export class JitoSender {
  readonly url: string;
  readonly timeoutMs: number;
  readonly #transactionsTransport: RpcTransport;
  readonly #bundlesTransport: RpcTransport;
  readonly #bundleOnlyTransport: RpcTransport;
  readonly #tipFloorUrl: string;
  readonly #random: () => number;
  #tipAccounts: readonly Address[] | undefined;
  #tipFloorCache: { at: number; lamports: bigint } | undefined;

  constructor(config: JitoSenderConfig = {}) {
    this.url = config.url ?? JITO_BLOCK_ENGINE_URLS[config.region ?? 'global'];
    this.timeoutMs = config.timeoutMs ?? 5_000;
    this.#tipFloorUrl = config.tipFloorUrl ?? JITO_TIP_FLOOR_URL;
    this.#random = config.random ?? Math.random;
    const transportConfig = (path: string) => ({
      url: `${this.url}${path}`,
      ...(config.fetchImpl ? { fetchImpl: config.fetchImpl } : {}),
    });
    this.#transactionsTransport = createEndpointTransport(transportConfig('/api/v1/transactions'));
    this.#bundleOnlyTransport = createEndpointTransport(
      transportConfig('/api/v1/transactions?bundleOnly=true'),
    );
    this.#bundlesTransport = createEndpointTransport(transportConfig('/api/v1/bundles'));
  }

  #signal(outer?: AbortSignal): AbortSignal {
    return outer
      ? AbortSignal.any([outer, AbortSignal.timeout(this.timeoutMs)])
      : AbortSignal.timeout(this.timeoutMs);
  }

  /** The 8 tip accounts, fetched once from the block engine and cached (they are constant). */
  async getTipAccounts(abortSignal?: AbortSignal): Promise<readonly Address[]> {
    if (this.#tipAccounts) return this.#tipAccounts;
    const envelope = await this.#bundlesTransport<JsonRpcEnvelope<readonly Address[]>>({
      payload: { id: 'bastion-tips', jsonrpc: '2.0', method: 'getTipAccounts', params: [] },
      signal: this.#signal(abortSignal),
    });
    if (envelope.error || !envelope.result || envelope.result.length === 0) {
      throw new BastionConfigError(
        `Jito getTipAccounts failed (${envelope.error?.message ?? 'empty result'}). ` +
          `Cannot tip without a tip account; check the block engine URL: ${this.url}`,
      );
    }
    this.#tipAccounts = envelope.result;
    return this.#tipAccounts;
  }

  /** Picks a tip account at random, per Jito guidance, to reduce account contention. */
  async pickTipAccount(abortSignal?: AbortSignal): Promise<Address> {
    const accounts = await this.getTipAccounts(abortSignal);
    return accounts[Math.floor(this.#random() * accounts.length)]!;
  }

  /**
   * Current 50th percentile of landed tips, in lamports, from Jito's tip floor API (a plain
   * GET endpoint returning SOL-denominated percentiles). Returns the minimum tip when the API
   * is unavailable: delivery must never depend on a statistics endpoint.
   */
  async tipFloorLamports(abortSignal?: AbortSignal): Promise<bigint> {
    const cached = this.#tipFloorCache;
    if (cached && Date.now() - cached.at < 10_000) return cached.lamports;
    try {
      const response = await fetch(this.#tipFloorUrl, { signal: this.#signal(abortSignal) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = (await response.json()) as { landed_tips_50th_percentile?: number }[];
      const sol = data[0]?.landed_tips_50th_percentile;
      if (typeof sol !== 'number' || !Number.isFinite(sol)) throw new Error('no percentile');
      const lamports = BigInt(Math.ceil(sol * 1_000_000_000));
      const floored = lamports > JITO_MIN_TIP_LAMPORTS ? lamports : JITO_MIN_TIP_LAMPORTS;
      this.#tipFloorCache = { at: Date.now(), lamports: floored };
      return floored;
    } catch {
      return JITO_MIN_TIP_LAMPORTS;
    }
  }

  /**
   * Submits a fully-signed transaction (base64 wire format) through the block engine.
   * Set `revertProtection` to send as a single-transaction bundle (`bundleOnly=true`): it will
   * only land if it does not revert. Throws on any transport or block engine error; the caller
   * decides whether to fall back to RPC.
   */
  async sendTransaction(
    wireTransactionBase64: string,
    options: Readonly<{ revertProtection?: boolean; abortSignal?: AbortSignal }> = {},
  ): Promise<string> {
    const transport = options.revertProtection
      ? this.#bundleOnlyTransport
      : this.#transactionsTransport;
    const envelope = await transport<JsonRpcEnvelope<string>>({
      payload: {
        id: 'bastion-jito-send',
        jsonrpc: '2.0',
        method: 'sendTransaction',
        params: [wireTransactionBase64, { encoding: 'base64' }],
      },
      signal: this.#signal(options.abortSignal),
    });
    if (envelope.error || typeof envelope.result !== 'string') {
      throw new Error(
        `Jito sendTransaction rejected: ${envelope.error?.message ?? 'no signature returned'}`,
      );
    }
    return envelope.result;
  }
}
