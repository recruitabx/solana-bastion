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

import { getBase58Decoder, getBase58Encoder } from '@solana/kit';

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
  /**
   * Block height past which this transaction can no longer land. Set from the lifetime window
   * for blockhash transactions; `undefined` for durable-nonce transactions, which never expire
   * on height - the property-accurate distinction that makes the durable-nonce demo real.
   */
  expiresAtHeight: number | undefined;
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
  /**
   * Creates a durable nonce account at a deterministic address derived from `seed`, so
   * durable-nonce sends can be exercised end-to-end. Returns the account address and its
   * initial nonce value.
   */
  createNonceAccount(seed?: number): { address: string; nonce: string };
  /** The current durable nonce value of a registered nonce account, if any. */
  nonceValue(address: string): string | undefined;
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

/**
 * Encodes a System-program nonce account (current version) holding `nonceValue`, as base64.
 * Layout: version u32 | state u32 | authority(32) | durableNonce(32) | feeCalculator u64.
 */
function encodeNonceAccount(authority: string, nonceValue: string): string {
  const bytes = new Uint8Array(80);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 1, true); // version: Current
  view.setUint32(4, 1, true); // state: Initialized
  bytes.set(getBase58Encoder().encode(authority).subarray(0, 32), 8);
  bytes.set(getBase58Encoder().encode(nonceValue).subarray(0, 32), 40);
  view.setBigUint64(72, 5000n, true); // feeCalculator.lamportsPerSignature
  return Buffer.from(bytes).toString('base64');
}

class Ledger {
  #slot: number;
  #blockhash: string;
  #blockhashRotatedAtSlot: number;
  readonly #options: Required<LedgerOptions>;
  readonly #random: () => number;
  readonly #transactions = new Map<string, MockTransactionRecord & { landPending?: boolean }>();
  readonly #nonceAccounts = new Map<string, { authority: string; nonce: string }>();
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
    // Land any pending transactions that have met their broadcast threshold and have not yet
    // expired. A blockhash transaction past its `expiresAtHeight` can never land - even if the
    // network recovers - exactly as on-chain. A durable-nonce transaction has no expiry, so it
    // lands as soon as the congestion (neverLand) clears.
    for (const tx of this.#transactions.values()) {
      const expired = tx.expiresAtHeight !== undefined && this.blockHeight() > tx.expiresAtHeight;
      if (
        tx.landedAtSlot === undefined &&
        !this.#policy.neverLand &&
        tx.broadcasts >= this.#policy.landAfterBroadcasts &&
        !expired
      ) {
        tx.landedAtSlot = this.#slot;
      }
    }
  }

  registerBroadcast(signature: string, viaJito: boolean, durableNonce: boolean): void {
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
        expiresAtHeight: durableNonce ? undefined : this.lastValidBlockHeight(),
      });
    }
    // Landing is evaluated on the next slot tick, mirroring how real clusters take >=1 slot.
  }

  transaction(signature: string): MockTransactionRecord | undefined {
    return this.#transactions.get(signature);
  }

  createNonceAccount(seed = 1): { address: string; nonce: string } {
    const rng = createSeededRandom(this.#options.seed ^ (seed * 104729));
    const address = base58FromSeed(rng);
    const authority = base58FromSeed(rng);
    const nonce = base58FromSeed(rng);
    this.#nonceAccounts.set(address, { authority, nonce });
    return { address, nonce };
  }

  nonceValue(address: string): string | undefined {
    return this.#nonceAccounts.get(address)?.nonce;
  }

  /** The base64-encoded account data for a nonce account, or null if it is not one. */
  accountInfoBase64(address: string): string | null {
    const account = this.#nonceAccounts.get(address);
    return account ? encodeNonceAccount(account.authority, account.nonce) : null;
  }

  transactionCount(): number {
    return this.#transactions.size;
  }

  statusOf(signature: string, asOfSlot: number): Record<string, unknown> | null {
    const tx = this.#transactions.get(signature);
    if (!tx || tx.landedAtSlot === undefined || tx.landedAtSlot > asOfSlot) return null;
    const confirmations = asOfSlot - tx.landedAtSlot;
    const err = this.#policy.failOnChain ? { InstructionError: [0, { Custom: 1 }] } : null;
    return {
      confirmationStatus:
        confirmations === 0
          ? 'processed'
          : confirmations >= this.#policy.finalizeAfterSlots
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

const SYSTEM_PROGRAM_ADDRESS_STR = '11111111111111111111111111111111';

/** Reads a shortvec (compact-u16) at `offset`, returning [value, nextOffset]. */
function readShortvec(bytes: Uint8Array, offset: number): [number, number] {
  let value = 0;
  let shift = 0;
  let o = offset;
  for (;;) {
    const byte = bytes[o++] ?? 0;
    value |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) break;
    shift += 7;
  }
  return [value, o];
}

/**
 * Returns true if the first instruction of a wire transaction is a System-program
 * AdvanceNonceAccount instruction - i.e. the transaction has a durable-nonce lifetime. Parses
 * just enough of the compiled message to reach instruction 0. Best-effort: any parse problem
 * is treated as "not a nonce transaction".
 */
export function isDurableNonceWire(wireBase64: string): boolean {
  try {
    const bytes = new Uint8Array(Buffer.from(wireBase64, 'base64'));
    let [sigCount, o] = readShortvec(bytes, 0);
    o += sigCount * 64;
    if ((bytes[o] ?? 0) & 0x80) o += 1; // v0 message version prefix
    o += 3; // message header (3 bytes)
    let acctCount: number;
    [acctCount, o] = readShortvec(bytes, o);
    const accountStarts: number[] = [];
    for (let i = 0; i < acctCount; i++) {
      accountStarts.push(o);
      o += 32;
    }
    o += 32; // recent blockhash / nonce
    let ixCount: number;
    [ixCount, o] = readShortvec(bytes, o);
    if (ixCount === 0) return false;
    const programIdIndex = bytes[o++] ?? 0;
    let acctIdxCount: number;
    [acctIdxCount, o] = readShortvec(bytes, o);
    o += acctIdxCount;
    let dataLen: number;
    [dataLen, o] = readShortvec(bytes, o);
    const programStart = accountStarts[programIdIndex];
    if (programStart === undefined || dataLen < 4) return false;
    const programAddress = getBase58Decoder().decode(
      bytes.subarray(programStart, programStart + 32),
    );
    // AdvanceNonceAccount is System-program instruction index 4 (u32 little-endian).
    return (
      programAddress === SYSTEM_PROGRAM_ADDRESS_STR &&
      bytes[o] === 4 &&
      bytes[o + 1] === 0 &&
      bytes[o + 2] === 0 &&
      bytes[o + 3] === 0
    );
  } catch {
    return false;
  }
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
          this.#ledger.registerBroadcast(signature, false, isDurableNonceWire(wire));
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
      case 'getAccountInfo': {
        const accountAddress = params[0] as string;
        const data = this.#ledger.accountInfoBase64(accountAddress);
        return rpcResult(request.id, {
          context,
          value:
            data === null
              ? null
              : {
                  data: [data, 'base64'],
                  executable: false,
                  lamports: 1_447_680,
                  owner: '11111111111111111111111111111111',
                  rentEpoch: 0,
                  space: 80,
                },
        });
      }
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
        JSON.stringify([{ landed_tips_25th_percentile: 1e-6, landed_tips_50th_percentile: 3e-6 }]),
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
        const headers: Record<string, string> = this.#failure === 429 ? { 'retry-after': '1' } : {};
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
        this.#ledger.registerBroadcast(signature, true, isDurableNonceWire(wire));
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
      createNonceAccount: (seed) => ledger.createNonceAccount(seed),
      nonceValue: (address) => ledger.nonceValue(address),
      transaction: (signature) => ledger.transaction(signature),
      transactionCount: () => ledger.transactionCount(),
    },
    close: async () => {
      ledger.close();
      await Promise.all([...servers.map((server) => server.close()), jito.close()]);
    },
  };
}
