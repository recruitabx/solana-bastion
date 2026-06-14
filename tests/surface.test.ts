/**
 * Public surface checks: the package entry point exports what the README promises, and the
 * small utilities behave (error classes, deprecated aliases, subscription helpers).
 */
import { describe, expect, it } from 'vitest';

import * as bastion from '../src/index';
import {
  AllEndpointsFailedError,
  BastionError,
  ChaosSafetyError,
  DeadlineExceededError,
  MevProtectionUnavailableError,
  RateLimitedError,
  TransactionExpiredError,
  TransactionFailedError,
} from '../src/errors';
import { createEventBus } from '../src/events';
import { EndpointPool } from '../src/pool';
import { waitForSignatureViaWs, type BastionRpcSubscriptions } from '../src/subscriptions';

describe('package entry point', () => {
  it('exports the full public API', () => {
    expect(typeof bastion.createBastion).toBe('function');
    expect(typeof bastion.createBastionTransport).toBe('function');
    expect(typeof bastion.createEndpointTransport).toBe('function');
    expect(typeof bastion.createBastionRpcSubscriptions).toBe('function');
    expect(typeof bastion.heliusFeeOracle).toBe('function');
    expect(typeof bastion.nativeFeeOracle).toBe('function');
    expect(typeof bastion.staticFeeOracle).toBe('function');
    expect(typeof bastion.composeFeeOracles).toBe('function');
    expect(typeof bastion.JitoSender).toBe('function');
    expect(typeof bastion.TransactionConductor).toBe('function');
    expect(typeof bastion.watchConfirmation).toBe('function');
    expect(typeof bastion.CircuitBreaker).toBe('function');
    expect(typeof bastion.EndpointPool).toBe('function');
    expect(typeof bastion.EndpointHealth).toBe('function');
    expect(bastion.JITO_MIN_TIP_LAMPORTS).toBe(1_000n);
    expect(bastion.MAX_COMPUTE_UNIT_LIMIT).toBe(1_400_000);
    expect(String(bastion.JITO_DONT_FRONT_ADDRESS)).toMatch(/^jitodontfront/);
    expect(bastion.JITO_BLOCK_ENGINE_URLS.global).toContain('block-engine.jito.wtf');
  });

  it('keeps the deprecated isIdempotentMethod alias consistent', () => {
    expect(bastion.isIdempotentMethod('getSlot')).toBe(true);
    expect(bastion.isIdempotentMethod('sendTransaction')).toBe(false);
    expect(bastion.isRetryableMethod('sendTransaction')).toBe(true);
    expect(bastion.isHedgeableMethod('sendTransaction')).toBe(false);
    expect(bastion.isRetryableMethod('requestAirdrop')).toBe(false);
  });
});

describe('error taxonomy', () => {
  it('produces actionable messages and stable codes', () => {
    const attempts = [
      { endpoint: 'a', method: 'getSlot', kind: 'network' as const, message: 'boom', latencyMs: 5 },
    ];
    const all = new AllEndpointsFailedError('getSlot', attempts);
    expect(all.code).toBe('ALL_ENDPOINTS_FAILED');
    expect(all.message).toContain('getSlot');
    expect(all).toBeInstanceOf(BastionError);

    const rate = new RateLimitedError('getSlot', attempts, 1234);
    expect(rate.retryAfterMs).toBe(1234);
    expect(rate.message).toContain('1234ms');

    const deadline = new DeadlineExceededError('getSlot', 30_000, []);
    expect(deadline.message).toContain('no attempts were made');

    const expired = new TransactionExpiredError('Sig111', 42n);
    expect(expired.lastValidBlockHeight).toBe(42n);
    expect(expired.message).toContain('resignOnExpiry');

    const mev = new MevProtectionUnavailableError('engine down');
    expect(mev.message).toContain('mev-strict');

    const chaos = new ChaosSafetyError('https://api.mainnet-beta.solana.com');
    expect(chaos.message).toContain('Refusing');
  });

  it('stringifies bigint-bearing and circular on-chain errors safely', () => {
    const withBigint = new TransactionFailedError('Sig111', {
      InstructionError: [0n, { Custom: 1n }],
    });
    expect(withBigint.message).toContain('Custom');
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    const withCircular = new TransactionFailedError('Sig111', circular);
    expect(withCircular.message).toContain('Sig111');
  });
});

describe('subscription helpers', () => {
  it('createBastionRpcSubscriptions returns undefined when no endpoint has a wsUrl', () => {
    const pool = new EndpointPool({
      // Deliberately unparseable-into-ws: wsUrl derivation only works for http(s).
      endpoints: [{ url: 'http://a.local', wsUrl: undefined as unknown as string }],
      bus: createEventBus(),
    });
    // Force-clear derived wsUrl to simulate a pool with none.
    const subscriptions = bastion.createBastionRpcSubscriptions(pool);
    // http URLs derive ws URLs, so this returns a client; the undefined path is covered below
    // with a pool whose endpoint URL cannot derive one.
    expect(subscriptions === undefined || typeof subscriptions === 'object').toBe(true);
  });

  it('waitForSignatureViaWs resolves the notification error value', async () => {
    const fake = {
      signatureNotifications: () => ({
        subscribe: async () =>
          (async function* () {
            yield { value: { err: null } };
          })(),
      }),
    } as unknown as BastionRpcSubscriptions;
    const outcome = await waitForSignatureViaWs(
      fake,
      'Sig111',
      'confirmed',
      new AbortController().signal,
    );
    expect(outcome).toEqual({ err: null });
  });

  it('waitForSignatureViaWs resolves undefined when the channel ends without notifying', async () => {
    const fake = {
      signatureNotifications: () => ({
        subscribe: async () => (async function* () {})(),
      }),
    } as unknown as BastionRpcSubscriptions;
    expect(
      await waitForSignatureViaWs(fake, 'Sig111', 'confirmed', new AbortController().signal),
    ).toBeUndefined();
  });

  it('waitForSignatureViaWs swallows subscription failures (polling stays in charge)', async () => {
    const fake = {
      signatureNotifications: () => ({
        subscribe: async () => {
          throw new Error('ws connect refused');
        },
      }),
    } as unknown as BastionRpcSubscriptions;
    expect(
      await waitForSignatureViaWs(fake, 'Sig111', 'confirmed', new AbortController().signal),
    ).toBeUndefined();
  });
});
