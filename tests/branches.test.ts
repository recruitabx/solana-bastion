/**
 * Targeted coverage of small fallback branches: config variations, default values, defensive
 * paths. Each case here pins behavior that a refactor could silently change.
 */
import {
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  generateKeyPairSigner,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  type Blockhash,
  type KeyPairSigner,
  type Transaction,
} from '@solana/kit';
import { getAddMemoInstruction } from '@solana-program/memo';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createBastion } from '../src/bastion';
import { createEventBus } from '../src/events';
import { heliusFeeOracle } from '../src/fees';
import { JitoSender } from '../src/jito';
import { bastionRpc } from '../src/kit-plugin';
import { EndpointPool } from '../src/pool';
import { instrumentBastion } from '../src/otel';
import { createBastionRpcSubscriptions } from '../src/subscriptions';
import { createMockCluster, type MockCluster } from '../src/testing';
import { watchConfirmation, type ConfirmationRpc } from '../src/confirm';
import { sleep } from '../src/backoff';
import { signerFromWalletStandardAccount, type WalletStandardWalletLike } from '../src/wallets';
import { createBastionTransport } from '../src/transport';
import { AllEndpointsFailedError } from '../src/errors';

let cluster: MockCluster;
beforeEach(async () => {
  cluster = await createMockCluster({ endpointCount: 2, slotMs: 20 });
});
afterEach(async () => {
  await cluster.close();
});

describe('createBastion config variations', () => {
  it('accepts the full option surface at once', async () => {
    const bastion = createBastion({
      endpoints: cluster.urls,
      strategy: 'round-robin',
      retry: { maxAttempts: 2 },
      backoff: { baseMs: 10, maxMs: 50 },
      hedging: { enabled: false },
      health: { slotLagThreshold: 30 },
      breaker: { failureThreshold: 5 },
      commitment: 'processed',
      fees: {
        oracle: heliusFeeOracle(cluster.urls[0]!),
        minMicroLamports: 1n,
        maxMicroLamports: 10n,
      },
      jito: { url: cluster.jito.url },
      subscriptions: true,
      onEvent: () => {},
      now: Date.now,
      random: Math.random,
    });
    expect(await bastion.rpc.getSlot().send()).toBeGreaterThan(0n);
    expect(bastion.jito).toBeInstanceOf(JitoSender);
    expect(bastion.feeOracle.name).toContain('helius');
  });

  it('accepts backoff without retry, and defaults everything else', async () => {
    const bastion = createBastion({ endpoints: cluster.urls, backoff: { baseMs: 5, maxMs: 20 } });
    expect(await bastion.rpc.getSlot().send()).toBeGreaterThan(0n);
    expect(bastion.feeOracle.name).toContain('native');
    expect(bastion.jito).toBeInstanceOf(JitoSender); // enabled by default (global region)
  });

  it('exposes rpcSubscriptions for ws-capable pools and the kit-plugin getter works', async () => {
    const bastion = createBastion({ endpoints: cluster.urls, jito: false });
    expect(bastion.rpcSubscriptions()).toBeDefined();

    const client = (await import('@solana/kit'))
      .createClient()
      .use(bastionRpc({ endpoints: cluster.urls, jito: false, subscriptions: false }));
    expect(client.rpcSubscriptions).toBeDefined();
  });
});

describe('pool ws derivation', () => {
  it('returns undefined wsUrl for non-http(s) endpoint schemes', () => {
    const pool = new EndpointPool({
      endpoints: ['ftp://files.example.com/rpc'],
      bus: createEventBus(),
    });
    expect(pool.endpoints[0]!.wsUrl).toBeUndefined();
    expect(createBastionRpcSubscriptions(pool)).toBeUndefined();
  });
});

describe('event bus resilience', () => {
  it('a throwing listener does not break other listeners or the emitter', () => {
    const bus = createEventBus();
    const seen: string[] = [];
    bus.on(() => {
      throw new Error('observer crashed');
    });
    bus.on((event) => seen.push(event.type));
    bus.emit({ type: 'endpoint:state', endpoint: 'x', state: 'healthy', at: 0 });
    expect(seen).toEqual(['endpoint:state']);
  });
});

describe('sleep abort without reason', () => {
  it('rejects with a DOMException AbortError', async () => {
    const controller = new AbortController();
    const pending = sleep(10_000, controller.signal);
    controller.abort();
    const error = await pending.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DOMException);
  });
});

describe('transport defensive paths', () => {
  it('treats unreadable single payloads as non-retryable', async () => {
    const bus = createEventBus();
    const pool = new EndpointPool({
      endpoints: cluster.urls.map((url) => ({ url })),
      bus,
      strategy: 'primary-with-failover',
    });
    await cluster.endpoints[0]!.kill();
    const transport = createBastionTransport({ pool, bus, hedging: { enabled: false } });
    await expect(transport({ payload: { not: 'json-rpc' } })).rejects.toBeInstanceOf(
      AllEndpointsFailedError,
    );
    expect(cluster.endpoints[1]!.stats().requests).toBe(0); // no failover for unknown payloads
  });

  it('classifies bigint JSON-RPC error codes (post-parse envelopes)', async () => {
    const bus = createEventBus();
    const pool = new EndpointPool({
      endpoints: [{ url: 'http://a.local' }, { url: 'http://b.local' }],
      bus,
      strategy: 'primary-with-failover',
      transportFactory: ({ label }) =>
        (async () =>
          label === 'a.local'
            ? { error: { code: -32005n, message: 'behind' }, id: 1, jsonrpc: '2.0' }
            : { id: 1, jsonrpc: '2.0', result: 'recovered' }) as never,
    });
    const transport = createBastionTransport({ pool, bus, hedging: { enabled: false } });
    const result = await transport<{ result: string }>({
      payload: { id: 1, jsonrpc: '2.0', method: 'getSlot', params: [] },
    });
    expect(result.result).toBe('recovered');
  });
});

describe('confirmation: ws ahead of statuses', () => {
  it('falls back to polling when the WS notification outruns getSignatureStatuses', async () => {
    const statuses: ({ confirmationStatus: string; err: null; slot: bigint } | null)[] = [
      null, // verification poll right after the ws notification: not visible yet
      null, // regular poll
      { confirmationStatus: 'confirmed', err: null, slot: 9n },
    ];
    let call = 0;
    const rpc: ConfirmationRpc = {
      getSignatureStatuses: () => ({
        send: async () => ({ value: [statuses[Math.min(call++, statuses.length - 1)] ?? null] }),
      }),
      getBlockHeight: () => ({ send: async () => 10n }),
    };
    const outcome = await watchConfirmation({
      rpc,
      signature: 'Sig111' as never,
      lastValidBlockHeight: 1_000n,
      commitment: 'confirmed',
      pollIntervalMs: 5,
      wsConfirmation: Promise.resolve({ err: null }),
    });
    expect(outcome.slot).toBe(9n);
  });
});

describe('wallet bridge defaults', () => {
  it('uses solana:mainnet by default and preserves lifetime-less transactions', async () => {
    const keypair = await generateKeyPairSigner();
    const chains: (string | undefined)[] = [];
    const wallet: WalletStandardWalletLike = {
      features: {
        'solana:signTransaction': {
          async signTransaction(...inputs: readonly { transaction: Uint8Array; chain?: string }[]) {
            return inputs.map((input) => {
              chains.push(input.chain);
              return { signedTransaction: input.transaction };
            });
          },
        },
      },
    };
    const signer = signerFromWalletStandardAccount(wallet, { address: keypair.address });
    // A real compiled transaction with its lifetimeConstraint deliberately stripped: the
    // bridge must not invent one.
    const compiled = compileTransaction(
      pipe(
        createTransactionMessage({ version: 0 }),
        (m) => setTransactionMessageFeePayerSigner(keypair, m),
        (m) => appendTransactionMessageInstructions([getAddMemoInstruction({ memo: 'x' })], m),
        (m) =>
          setTransactionMessageLifetimeUsingBlockhash(
            {
              blockhash: cluster.ledger.currentBlockhash() as Blockhash,
              lastValidBlockHeight: 1_000n,
            },
            m,
          ),
      ),
    );
    const bare: Transaction = {
      messageBytes: compiled.messageBytes,
      signatures: compiled.signatures,
    };
    const [signed] = await signer.modifyAndSignTransactions([bare]);
    expect('lifetimeConstraint' in signed!).toBe(false);
    expect(chains[0]).toBe('solana:mainnet');
  });
});

describe('otel without meter or health', () => {
  it('runs tracer-only on a bare event source', async () => {
    const bus = createEventBus();
    const spans: string[] = [];
    const instrumentation = instrumentBastion(
      { on: bus.on.bind(bus) },
      {
        tracer: {
          startSpan: () => ({
            addEvent: (name: string) => void spans.push(name),
            setAttribute: () => {},
            setStatus: () => {},
            end: () => {},
          }),
        },
      },
    );
    bus.emit({ type: 'tx:stage', stage: 'built', txId: 't1', at: 1 });
    bus.emit({ type: 'tx:stage', stage: 'confirmed', txId: 't1', slot: 5n, at: 2 });
    bus.emit({
      type: 'request:retry',
      method: 'getSlot',
      endpoint: 'a',
      attempt: 0,
      delayMs: 1,
      reason: 'network',
      at: 3,
    });
    instrumentation.dispose();
    expect(spans).toContain('built');
  });
});

describe('jito sender with caller abort signals', () => {
  it('threads abort signals through tip account and send calls', async () => {
    const sender = new JitoSender({ url: cluster.jito.url });
    const controller = new AbortController();
    const accounts = await sender.getTipAccounts(controller.signal);
    expect(accounts).toHaveLength(8);
    const wire = Buffer.concat([Buffer.from([1]), Buffer.alloc(64, 6), Buffer.from([0])]).toString(
      'base64',
    );
    const signature = await sender.sendTransaction(wire, { abortSignal: controller.signal });
    expect(signature.length).toBeGreaterThan(30);
  });
});

describe('helius oracle error without message', () => {
  it('falls back to the unknown label', async () => {
    const oracle = heliusFeeOracle('http://x', { fetchJson: async () => ({ error: {} }) });
    await expect(oracle.estimateMicroLamportsPerCu({})).rejects.toThrow(/unknown/);
  });
});

describe('keypair signer type helper', () => {
  it('mock wallets sign with real keys (sanity anchor for the suite)', async () => {
    const keypair: KeyPairSigner = await generateKeyPairSigner();
    expect(keypair.address.length).toBeGreaterThan(30);
  });
});
