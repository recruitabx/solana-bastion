/**
 * An in-process mock Solana cluster for resilience testing. Node-only (`solana-bastion/testing`).
 *
 * It runs N real HTTP servers (one per "RPC provider") sharing one ledger, plus a mock Jito
 * block engine. Each endpoint applies its own scriptable {@link FaultProfile}: drops, hangs,
 * latency, 429 bursts, HTTP errors, malformed bodies, slot lag, and method-level RPC errors.
 * Everything is deterministic under a seed, so failing scenarios replay exactly.
 *
 * This powers Bastion's own test suite and `bastion chaos`, and is exported so dApp teams can
 * point their own integration tests at a hostile-but-controlled cluster.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';

import { getBase58Decoder } from '@solana/kit';

import { createSeededRandom, type EndpointStats, type FaultProfile } from './scenario';

/** How and when broadcast transactions land. */
export type TransactionLandPolicy = Readonly<{
  /** A transaction lands only once it has been broadcast at least this many times. Default 1. */
  landAfterBroadcasts?: number;
  /** Registered transactions never land (for expiry testing). Default false. */
  neverLand?: boolean;
  /** Landed transactions fail on-chain with an InstructionError. Default false. */
  failOnChain?: boolean;
  /** Slots between landing and `finalized` status. Default 8. */
  finalizeAfterSlots?: number;
}>;

export type MockTransactionRecord = {
  signature: string;
  broadcasts: number;
  viaJito: boolean;
  landedAtSlot: number | undefined;
  /** The land policy captured when this transaction was first seen (mirrors a real cluster: a
   * policy change cannot resurrect a transaction whose lifetime already played out). */
  policy: Required<TransactionLandPolicy>;
};

type LedgerOptions = Readonly<{
  /** Milliseconds per slot. 0 disables the timer; advance slots manually. Default 40. */
  slotMs?: number;
  /** Slots between blockhash rotations. Default 20. */
  blockhashRotateSlots?: number;
  /** `lastValidBlockHeight` offset reported by getLatestBlockhash. Default 150. */
  validBlockHeightOffset?: number;
  /** Compute units reported by simulateTransaction. Default 5_000. */
  simulatedUnitsConsumed?: number;
  /** Microlamports per CU samples served by getRecentPrioritizationFees. */
  prioritizationFees?: readonly number[];
  /** Value served by the Helius-style getPriorityFeeEstimate method. Default 12_345. */
  priorityFeeEstimate?: number;
  seed?: number;
}>;

export type MockClusterOptions = LedgerOptions &
  Readonly<{
    /** Number of RPC endpoints to start. Default 3. */
    endpointCount?: number;
    /** Initial fault profiles, by endpoint index. */
    faults?: readonly FaultProfile[];
    /** Land policy for broadcast transactions. */
    transactionPolicy?: TransactionLandPolicy;
  }>;

export type MockEndpoint = {
  readonly url: string;
  readonly index: number;
  setFaults(profile: FaultProfile): void;
  getFaults(): FaultProfile;
  /** Stops the server: connections are refused until {@link restore} is called. */
  kill(): Promise<void>;
  restore(): Promise<void>;
  stats(): EndpointStats;
};

export type MockJito = {
  readonly url: string;
  /** When set, sendTransaction responds with this HTTP status (or hangs with 'hang'). */
  setFailure(mode: number | 'hang' | null): void;
  stats(): { sendTransactions: number; bundleOnlySends: number };
  /** The most recent wire transaction (base64) accepted by the block engine. */
  lastTransactionBase64(): string | undefined;
  readonly tipAccounts: readonly string[];
};

export type MockLedger = {
  slot(): number;
  blockHeight(): number;
  currentBlockhash(): string;
  advanceSlots(count: number): void;
  setTransactionPolicy(policy: TransactionLandPolicy): void;
  /** Changes the lifetime window reported by getLatestBlockhash from now on. */
  setValidBlockHeightOffset(offset: number): void;
  transaction(signature: string): MockTransactionRecord | undefined;
  transactionCount(): number;
};

export type MockCluster = {
  readonly endpoints: readonly MockEndpoint[];
  readonly urls: readonly string[];
  readonly jito: MockJito;
  readonly ledger: MockLedger;
  close(): Promise<void>;
};

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

/** Deterministic, VALID base58 strings (32 bytes) for blockhashes and tip accounts. */
function base58FromSeed(random: () => number): string {
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) bytes[i] = Math.floor(random() * 256);
  return getBase58Decoder().decode(bytes);
}

class Ledger {
  #slot: number;
  #blockhash: string;
  #blockhashRotatedAtSlot: number;
  readonly #options: Required<LedgerOptions>;
  readonly #random: () => number;
  readonly #transactions = new Map<string, MockTransactionRecord & { landPending?: boolean }>();
  #policy: Required<TransactionLandPolicy>;
  #validBlockHeightOffset: number;
  #timer: ReturnType<typeof setInterval> | undefined;

  constructor(options: LedgerOptions, policy: TransactionLandPolicy) {
    this.#options = {
      slotMs: options.slotMs ?? 40,
      blockhashRotateSlots: options.blockhashRotateSlots ?? 20,
      validBlockHeightOffset: options.validBlockHeightOffset ?? 150,
      simulatedUnitsConsumed: options.simulatedUnitsConsumed ?? 5_000,
      prioritizationFees: options.prioritizationFees ?? [0, 1_000, 5_000, 10_000, 20_000],
      priorityFeeEstimate: options.priorityFeeEstimate ?? 12_345,
      seed: options.seed ?? 42,
    };
    this.#policy = this.#resolvePolicy(policy);
    this.#validBlockHeightOffset = this.#options.validBlockHeightOffset;
    this.#random = createSeededRandom(this.#options.seed);
    this.#slot = 1_000;
    this.#blockhash = base58FromSeed(this.#random);
    this.#blockhashRotatedAtSlot = this.#slot;
    if (this.#options.slotMs > 0) {
      this.#timer = setInterval(() => this.advanceSlots(1), this.#options.slotMs);
      this.#timer.unref?.();
    }
  }

  #resolvePolicy(policy: TransactionLandPolicy): Required<TransactionLandPolicy> {
    return {
      landAfterBroadcasts: policy.landAfterBroadcasts ?? 1,
      neverLand: policy.neverLand ?? false,
      failOnChain: policy.failOnChain ?? false,
      finalizeAfterSlots: policy.finalizeAfterSlots ?? 8,
    };
  }

  setPolicy(policy: TransactionLandPolicy): void {
    this.#policy = this.#resolvePolicy(policy);
  }

  get options(): Required<LedgerOptions> {
    return this.#options;
  }

  slot(): number {
    return this.#slot;
  }

  /** The mock keeps block height locked to slot, which is fine for lifetime arithmetic. */
  blockHeight(): number {
    return this.#slot;
  }

  currentBlockhash(): string {
    return this.#blockhash;
  }

  lastValidBlockHeight(): number {
    return this.blockHeight() + this.#validBlockHeightOffset;
  }

  setValidBlockHeightOffset(offset: number): void {
    this.#validBlockHeightOffset = offset;
  }

  advanceSlots(count: number): void {
    this.#slot += count;
    // A real cluster never serves a blockhash beyond its validity window: once
    // lastValidBlockHeight passes, a fresh getLatestBlockhash returns a NEW hash. So the
    // rotation period can never exceed the validity offset.
    const rotateSlots = Math.min(
      this.#options.blockhashRotateSlots,
      Math.max(1, this.#validBlockHeightOffset),
    );
    if (this.#slot - this.#blockhashRotatedAtSlot >= rotateSlots) {
      this.#blockhash = base58FromSeed(this.#random);
      this.#blockhashRotatedAtSlot = this.#slot;
    }
    // Land any pending transactions that have met their broadcast threshold.
    for (const tx of this.#transactions.values()) {
      if (
        tx.landedAtSlot === undefined &&
        !tx.policy.neverLand &&
        tx.broadcasts >= tx.policy.landAfterBroadcasts
      ) {
        tx.landedAtSlot = this.#slot;
      }
    }
  }

  registerBroadcast(signature: string, viaJito: boolean): void {
    const existing = this.#transactions.get(signature);
    if (existing) {
      existing.broadcasts += 1;
      if (viaJito) existing.viaJito = true;
    } else {
      this.#transactions.set(signature, {
        signature,
        broadcasts: 1,
        viaJito,
        landedAtSlot: undefined,
        policy: this.#policy,
      });
    }
    // Landing is evaluated on the next slot tick, mirroring how real clusters take >=1 slot.
  }

  transaction(signature: string): MockTransactionRecord | undefined {
    return this.#transactions.get(signature);
  }

  transactionCount(): number {
    return this.#transactions.size;
  }

  statusOf(signature: string, asOfSlot: number): Record<string, unknown> | null {
    const tx = this.#transactions.get(signature);
    if (!tx || tx.landedAtSlot === undefined || tx.landedAtSlot > asOfSlot) return null;
    const confirmations = asOfSlot - tx.landedAtSlot;
    const err = tx.policy.failOnChain ? { InstructionError: [0, { Custom: 1 }] } : null;
    return {
      confirmationStatus:
        confirmations === 0
          ? 'processed'
          : confirmations >= tx.policy.finalizeAfterSlots
            ? 'finalized'
            : 'confirmed',
      confirmations: confirmations === 0 ? 0 : confirmations,
      err,
      slot: tx.landedAtSlot,
      status: err ? { Err: err } : { Ok: null },
    };
  }

  close(): void {
    if (this.#timer !== undefined) clearInterval(this.#timer);
  }
}

/** Extracts the (first) signature of a base64-encoded wire transaction, as base58. */
export function signatureOfWireTransactionBase64(wireBase64: string): string {
  const bytes = Buffer.from(wireBase64, 'base64');
  const signatureCount = bytes[0] ?? 0;
  if (signatureCount === 0 || signatureCount >= 0x80 || bytes.length < 1 + 64) {
    throw new Error('Unsupported or unsigned wire transaction');
  }
  return getBase58Decoder().decode(bytes.subarray(1, 65));
}

type JsonRpcRequest = { id: unknown; jsonrpc: string; method: string; params?: unknown[] };

function rpcResult(id: unknown, result: unknown): Record<string, unknown> {
  return { id, jsonrpc: '2.0', result };
}

function rpcError(id: unknown, code: number, message: string): Record<string, unknown> {
  return { id, jsonrpc: '2.0', error: { code, message } };
}

class EndpointServer {
  readonly index: number;
  #server: Server;
  #port = 0;
  #faults: FaultProfile;
  readonly #ledger: Ledger;
  readonly #random: () => number;
  readonly #sockets = new Set<Socket>();
  readonly #stats: EndpointStats = {
    requests: 0,
    byMethod: {},
    rejected429: 0,
    dropped: 0,
    hung: 0,
  };
  #requestCounter = 0;

  constructor(index: number, ledger: Ledger, faults: FaultProfile, seed: number) {
    this.index = index;
    this.#ledger = ledger;
    this.#faults = faults;
    this.#random = createSeededRandom(seed);
    this.#server = this.#createServer();
  }

  #createServer(): Server {
    const server = createServer((request, response) => {
      void this.#handle(request, response);
    });
    server.on('connection', (socket) => {
      this.#sockets.add(socket);
      socket.on('close', () => this.#sockets.delete(socket));
    });
    return server;
  }

  async listen(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.#server.listen(this.#port, '127.0.0.1', () => {
        const address = this.#server.address();
        if (address !== null && typeof address === 'object') this.#port = address.port;
        resolve();
      });
    });
  }

  get url(): string {
    return `http://127.0.0.1:${this.#port}`;
  }

  setFaults(profile: FaultProfile): void {
    this.#faults = profile;
  }

  getFaults(): FaultProfile {
    return this.#faults;
  }

  stats(): EndpointStats {
    return this.#stats;
  }

  async kill(): Promise<void> {
    for (const socket of this.#sockets) socket.destroy();
    this.#sockets.clear();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }

  async restore(): Promise<void> {
    this.#server = this.#createServer();
    await this.listen();
  }

  async close(): Promise<void> {
    await this.kill();
  }

  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    this.#requestCounter += 1;
    this.#stats.requests += 1;
    const requestNumber = this.#requestCounter;
    const faults = this.#faults;

    if (faults.latency) {
      const jitter = faults.latency.jitterMs ?? 0;
      const delay = Math.max(0, faults.latency.baseMs + (this.#random() * 2 - 1) * jitter);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
    if (faults.dropRate !== undefined && this.#random() < faults.dropRate) {
      this.#stats.dropped += 1;
      request.socket.destroy();
      return;
    }
    if (faults.hangRate !== undefined && this.#random() < faults.hangRate) {
      this.#stats.hung += 1;
      return; // Never respond; socket is torn down when the server closes.
    }
    if (faults.rateLimit && requestNumber % faults.rateLimit.every === 0) {
      this.#stats.rejected429 += 1;
      const retryAfterMs = faults.rateLimit.retryAfterMs ?? 1_000;
      response.writeHead(429, { 'retry-after': String(Math.ceil(retryAfterMs / 1_000)) });
      response.end('Too Many Requests');
      return;
    }
    if (faults.httpError && requestNumber % faults.httpError.every === 0) {
      response.writeHead(faults.httpError.status, { 'content-type': 'text/plain' });
      response.end('Injected server error');
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(await readBody(request));
    } catch {
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end(JSON.stringify(rpcError(null, -32700, 'Parse error')));
      return;
    }

    if (faults.malformedRate !== undefined && this.#random() < faults.malformedRate) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"jsonrpc":"2.0", this is not json');
      return;
    }

    const reply = Array.isArray(parsed)
      ? parsed.map((entry) => this.#dispatch(entry as JsonRpcRequest, faults))
      : this.#dispatch(parsed as JsonRpcRequest, faults);
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(reply));
  }

  #dispatch(request: JsonRpcRequest, faults: FaultProfile): Record<string, unknown> {
    const method = request.method ?? 'unknown';
    this.#stats.byMethod[method] = (this.#stats.byMethod[method] ?? 0) + 1;

    const injectedErrorCode = faults.rpcErrorOnMethods?.[method];
    if (injectedErrorCode !== undefined) {
      return rpcError(request.id, injectedErrorCode, `Injected RPC error for ${method}`);
    }

    // This endpoint's view of the chain, shifted back by its slot lag.
    const lag = faults.slotLag ?? 0;
    const slot = Math.max(0, this.#ledger.slot() - lag);
    const blockHeight = Math.max(0, this.#ledger.blockHeight() - lag);
    const context = { apiVersion: '2.3.0', slot };
    const params = request.params ?? [];

    switch (method) {
      case 'getLatestBlockhash':
        return rpcResult(request.id, {
          context,
          value: {
            blockhash: this.#ledger.currentBlockhash(),
            lastValidBlockHeight: this.#ledger.lastValidBlockHeight() - lag,
          },
        });
      case 'getBlockHeight':
        return rpcResult(request.id, blockHeight);
      case 'getSlot':
        return rpcResult(request.id, slot);
      case 'getHealth':
        if (lag > 0) {
          return rpcError(request.id, -32005, `Node is behind by ${lag} slots`);
        }
        return rpcResult(request.id, 'ok');
      case 'getVersion':
        return rpcResult(request.id, { 'feature-set': 1, 'solana-core': '2.3.0' });
      case 'getSignatureStatuses': {
        const signatures = (params[0] as string[] | undefined) ?? [];
        return rpcResult(request.id, {
          context,
          value: signatures.map((signature) => this.#ledger.statusOf(signature, slot)),
        });
      }
      case 'sendTransaction': {
        const wire = params[0] as string;
        try {
          const signature = signatureOfWireTransactionBase64(wire);
          this.#ledger.registerBroadcast(signature, false);
          return rpcResult(request.id, signature);
        } catch (error) {
          return rpcError(request.id, -32602, `Invalid transaction: ${String(error)}`);
        }
      }
      case 'simulateTransaction':
        return rpcResult(request.id, {
          context,
          value: {
            accounts: null,
            err: null,
            innerInstructions: null,
            loadedAccountsDataSize: 0,
            logs: ['Program mock invoke [1]', 'Program mock success'],
            replacementBlockhash: null,
            returnData: null,
            unitsConsumed: this.#ledger.options.simulatedUnitsConsumed,
          },
        });
      case 'getRecentPrioritizationFees': {
        const fees = this.#ledger.options.prioritizationFees;
        return rpcResult(
          request.id,
          fees.map((fee, i) => ({ prioritizationFee: fee, slot: Math.max(0, slot - i) })),
        );
      }
      case 'getPriorityFeeEstimate':
        // Helius-style external fee API, served by the same mock for convenience.
        return rpcResult(request.id, {
          priorityFeeEstimate: this.#ledger.options.priorityFeeEstimate,
        });
      case 'getEpochInfo':
        return rpcResult(request.id, {
          absoluteSlot: slot,
          blockHeight,
          epoch: 1,
          slotIndex: slot % 432_000,
          slotsInEpoch: 432_000,
          transactionCount: this.#ledger.transactionCount(),
        });
      default:
        return rpcError(request.id, -32601, `Method not found: ${method}`);
    }
  }
}

class JitoServer {
  #server: Server;
  #port = 0;
  #failure: number | 'hang' | null = null;
  readonly #ledger: Ledger;
  readonly #sockets = new Set<Socket>();
  readonly tipAccounts: readonly string[];
  #sendTransactions = 0;
  #bundleOnlySends = 0;
  #lastWire: string | undefined;

  constructor(ledger: Ledger, seed: number) {
    this.#ledger = ledger;
    const random = createSeededRandom(seed ^ 0x7e57);
    this.tipAccounts = Array.from({ length: 8 }, () => base58FromSeed(random));
    this.#server = createServer((request, response) => {
      void this.#handle(request, response);
    });
    this.#server.on('connection', (socket) => {
      this.#sockets.add(socket);
      socket.on('close', () => this.#sockets.delete(socket));
    });
  }

  async listen(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.#server.listen(0, '127.0.0.1', () => {
        const address = this.#server.address();
        if (address !== null && typeof address === 'object') this.#port = address.port;
        resolve();
      });
    });
  }

  get url(): string {
    return `http://127.0.0.1:${this.#port}`;
  }

  setFailure(mode: number | 'hang' | null): void {
    this.#failure = mode;
  }

  stats(): { sendTransactions: number; bundleOnlySends: number } {
    return { bundleOnlySends: this.#bundleOnlySends, sendTransactions: this.#sendTransactions };
  }

  lastTransactionBase64(): string | undefined {
    return this.#lastWire;
  }

  async close(): Promise<void> {
    for (const socket of this.#sockets) socket.destroy();
    this.#sockets.clear();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }

  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', this.url);
    if (request.method === 'GET' && url.pathname.endsWith('/tip_floor')) {
      // Mirrors Jito's tip floor API shape (SOL-denominated percentiles).
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify([
          { landed_tips_25th_percentile: 1e-6, landed_tips_50th_percentile: 3e-6 },
        ]),
      );
      return;
    }
    const body = await readBody(request);
    let parsed: JsonRpcRequest;
    try {
      parsed = JSON.parse(body) as JsonRpcRequest;
    } catch {
      response.writeHead(400);
      response.end();
      return;
    }

    if (parsed.method === 'getTipAccounts') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(rpcResult(parsed.id, this.tipAccounts)));
      return;
    }

    if (parsed.method === 'sendTransaction') {
      if (this.#failure === 'hang') return;
      if (typeof this.#failure === 'number') {
        const headers: Record<string, string> =
          this.#failure === 429 ? { 'retry-after': '1' } : {};
        response.writeHead(this.#failure, headers);
        response.end('Injected Jito failure');
        return;
      }
      this.#sendTransactions += 1;
      if (url.searchParams.get('bundleOnly') === 'true') this.#bundleOnlySends += 1;
      const wire = (parsed.params ?? [])[0] as string;
      this.#lastWire = wire;
      try {
        const signature = signatureOfWireTransactionBase64(wire);
        this.#ledger.registerBroadcast(signature, true);
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(rpcResult(parsed.id, signature)));
      } catch (error) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(rpcError(parsed.id, -32602, String(error))));
      }
      return;
    }

    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(rpcError(parsed.id, -32601, `Method not found: ${parsed.method}`)));
  }
}

/** Starts a mock cluster. Always `await cluster.close()` when done. */
export async function createMockCluster(options: MockClusterOptions = {}): Promise<MockCluster> {
  const ledger = new Ledger(options, options.transactionPolicy ?? {});
  const seed = options.seed ?? 42;
  const endpointCount = options.endpointCount ?? 3;
  const servers: EndpointServer[] = [];
  for (let i = 0; i < endpointCount; i++) {
    const server = new EndpointServer(i, ledger, options.faults?.[i] ?? {}, seed + i * 7919);
    await server.listen();
    servers.push(server);
  }
  const jito = new JitoServer(ledger, seed);
  await jito.listen();

  const endpoints: MockEndpoint[] = servers.map((server) => ({
    get url() {
      return server.url;
    },
    index: server.index,
    setFaults: (profile) => server.setFaults(profile),
    getFaults: () => server.getFaults(),
    kill: () => server.kill(),
    restore: () => server.restore(),
    stats: () => server.stats(),
  }));

  return {
    endpoints,
    get urls() {
      return endpoints.map((endpoint) => endpoint.url);
    },
    jito: {
      get url() {
        return jito.url;
      },
      setFailure: (mode) => jito.setFailure(mode),
      stats: () => jito.stats(),
      lastTransactionBase64: () => jito.lastTransactionBase64(),
      tipAccounts: jito.tipAccounts,
    },
    ledger: {
      slot: () => ledger.slot(),
      blockHeight: () => ledger.blockHeight(),
      currentBlockhash: () => ledger.currentBlockhash(),
      advanceSlots: (count) => ledger.advanceSlots(count),
      setTransactionPolicy: (policy) => ledger.setPolicy(policy),
      setValidBlockHeightOffset: (offset) => ledger.setValidBlockHeightOffset(offset),
      transaction: (signature) => ledger.transaction(signature),
      transactionCount: () => ledger.transactionCount(),
    },
    close: async () => {
      ledger.close();
      await Promise.all([...servers.map((server) => server.close()), jito.close()]);
    },
  };
}
