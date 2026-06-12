import { describe, expect, it } from 'vitest';

import {
  AllEndpointsFailedError,
  DeadlineExceededError,
  RateLimitedError,
} from '../src/errors';
import { HttpResponseError, MalformedResponseError } from '../src/http';
import { createBastionTransport } from '../src/transport';
import {
  delayed,
  envelope,
  fakePool,
  GET_SLOT_PAYLOAD,
  SEND_TX_PAYLOAD,
  type FakeBehavior,
} from './helpers';

function transportOver(
  behaviors: Record<string, FakeBehavior>,
  options: {
    retry?: Parameters<typeof createBastionTransport>[0]['retry'];
    hedging?: Parameters<typeof createBastionTransport>[0]['hedging'];
    strategy?: 'weighted-health' | 'round-robin' | 'lowest-latency' | 'primary-with-failover';
  } = {},
) {
  const { pool, bus, events, counts } = fakePool(behaviors, {
    strategy: options.strategy ?? 'primary-with-failover',
  });
  const transport = createBastionTransport({
    pool,
    bus,
    retry: { perAttemptTimeoutMs: 250, overallDeadlineMs: 2_000, ...options.retry },
    hedging: { enabled: false, ...options.hedging },
    random: () => 0.5,
  });
  return { transport, pool, events, counts };
}

describe('bastion transport: success paths', () => {
  it('returns the first healthy response and tracks health + slots', async () => {
    const { transport, pool } = transportOver({
      a: () => envelope({ context: { slot: 1234n }, value: 'ok' }),
      b: () => envelope('untouched'),
    });
    const result = await transport<{ result: { value: string } }>({ payload: GET_SLOT_PAYLOAD });
    expect(result.result.value).toBe('ok');
    const snapshot = pool.snapshot();
    expect(snapshot.maxSlot).toBe(1234n);
    expect(snapshot.endpoints[0]!.totalRequests).toBe(1);
    expect(snapshot.endpoints[1]!.totalRequests).toBe(0);
  });

  it('fails over to the next endpoint on network errors', async () => {
    const { transport, counts, events } = transportOver({
      a: () => {
        throw new TypeError('fetch failed');
      },
      b: () => envelope(42n),
    });
    const result = await transport<{ result: bigint }>({ payload: GET_SLOT_PAYLOAD });
    expect(result.result).toBe(42n);
    expect(counts['a']).toBe(1);
    expect(counts['b']).toBe(1);
    const failure = events.find((e) => e.type === 'request:failure');
    expect(failure).toMatchObject({ endpoint: 'a', kind: 'network' });
    expect(events.some((e) => e.type === 'request:retry')).toBe(true);
  });

  it('fails over on 5xx and malformed responses', async () => {
    const { transport } = transportOver({
      a: () => {
        throw new HttpResponseError('http://a.local', 503);
      },
      b: () => {
        throw new MalformedResponseError('http://b.local');
      },
      c: () => envelope('survived'),
    });
    const result = await transport<{ result: string }>({ payload: GET_SLOT_PAYLOAD });
    expect(result.result).toBe('survived');
  });

  it('treats endpoint-health RPC error envelopes as failures and retries elsewhere', async () => {
    const { transport, counts } = transportOver({
      a: () => ({ id: 1, jsonrpc: '2.0', error: { code: -32005, message: 'Node is behind' } }),
      b: () => envelope('healthy answer'),
    });
    const result = await transport<{ result: string }>({ payload: GET_SLOT_PAYLOAD });
    expect(result.result).toBe('healthy answer');
    expect(counts['a']).toBe(1);
  });

  it('passes through request-level RPC error envelopes untouched (kit raises them)', async () => {
    const { transport, counts } = transportOver({
      a: () => ({ id: 1, jsonrpc: '2.0', error: { code: -32602, message: 'Invalid params' } }),
      b: () => envelope('should not be reached'),
    });
    const result = await transport<{ error: { code: number } }>({ payload: GET_SLOT_PAYLOAD });
    expect(result.error.code).toBe(-32602);
    expect(counts['b']).toBe(0);
  });

  it('times out a stuck endpoint and moves on', async () => {
    const { transport, events } = transportOver(
      {
        a: ({ signal }) => delayed(60_000, envelope('never'), signal),
        b: () => envelope('rescued'),
      },
      { retry: { perAttemptTimeoutMs: 50 } },
    );
    const result = await transport<{ result: string }>({ payload: GET_SLOT_PAYLOAD });
    expect(result.result).toBe('rescued');
    const failure = events.find((e) => e.type === 'request:failure');
    expect(failure).toMatchObject({ endpoint: 'a', kind: 'timeout' });
  });
});

describe('bastion transport: hedging', () => {
  it('hedges slow reads and the fastest response wins', async () => {
    const { transport, events, counts } = transportOver(
      {
        a: ({ signal }) => delayed(500, envelope('slow'), signal),
        b: () => envelope('fast hedge'),
      },
      { hedging: { enabled: true, delayMs: 30 } },
    );
    const result = await transport<{ result: string }>({ payload: GET_SLOT_PAYLOAD });
    expect(result.result).toBe('fast hedge');
    expect(counts['a']).toBe(1);
    expect(counts['b']).toBe(1);
    const hedgeEvent = events.find((e) => e.type === 'request:hedge');
    expect(hedgeEvent).toMatchObject({ primaryEndpoint: 'a', hedgeEndpoint: 'b', afterMs: 30 });
  });

  it('does not hedge when the primary answers within the hedge delay', async () => {
    const { transport, counts } = transportOver(
      {
        a: () => envelope('prompt'),
        b: () => envelope('should stay idle'),
      },
      { hedging: { enabled: true, delayMs: 200 } },
    );
    await transport({ payload: GET_SLOT_PAYLOAD });
    expect(counts['a']).toBe(1);
    expect(counts['b']).toBe(0);
  });

  it('a lost hedge race does not poison the loser endpoint health', async () => {
    const { transport, pool } = transportOver(
      {
        a: ({ signal }) => delayed(300, envelope('slow loser'), signal),
        b: () => envelope('winner'),
      },
      { hedging: { enabled: true, delayMs: 10 } },
    );
    await transport({ payload: GET_SLOT_PAYLOAD });
    // Give the aborted loser a beat to settle its bookkeeping.
    await new Promise((resolve) => setTimeout(resolve, 20));
    const [a, b] = pool.snapshot().endpoints;
    expect(a!.failedRequests).toBe(0);
    expect(b!.totalRequests).toBe(1);
  });

  it('survives the primary failing while the hedge succeeds', async () => {
    const { transport } = transportOver(
      {
        a: async ({ signal }) => {
          await delayed(50, null, signal);
          throw new TypeError('fetch failed late');
        },
        b: () => envelope('hedge to the rescue'),
      },
      { hedging: { enabled: true, delayMs: 10 } },
    );
    const result = await transport<{ result: string }>({ payload: GET_SLOT_PAYLOAD });
    expect(result.result).toBe('hedge to the rescue');
  });

  it('never hedges sendTransaction', async () => {
    const { transport, counts } = transportOver(
      {
        a: ({ signal }) => delayed(100, envelope('sig'), signal),
        b: () => envelope('must not run'),
      },
      { hedging: { enabled: true, delayMs: 5 } },
    );
    const result = await transport<{ result: string }>({ payload: SEND_TX_PAYLOAD });
    expect(result.result).toBe('sig');
    expect(counts['b']).toBe(0);
  });
});

describe('bastion transport: send semantics', () => {
  it('fails over sendTransaction with the same bytes (same signature, safe by construction)', async () => {
    const payloads: unknown[] = [];
    const { transport, counts } = transportOver({
      a: ({ payload }) => {
        payloads.push(payload);
        throw new TypeError('fetch failed');
      },
      b: ({ payload }) => {
        payloads.push(payload);
        return envelope('landed elsewhere');
      },
    });
    const result = await transport<{ result: string }>({ payload: SEND_TX_PAYLOAD });
    expect(result.result).toBe('landed elsewhere');
    expect(counts['a']).toBe(1);
    expect(counts['b']).toBe(1);
    // Byte-identical payload on every attempt: this is what makes send failover safe.
    expect(payloads[0]).toBe(payloads[1]);
  });

  it('never retries requestAirdrop (single attempt)', async () => {
    const { transport, counts } = transportOver({
      a: () => {
        throw new TypeError('fetch failed');
      },
      b: () => envelope('must not be reached'),
    });
    await expect(
      transport({
        payload: { id: 1, jsonrpc: '2.0', method: 'requestAirdrop', params: ['x', 1] },
      }),
    ).rejects.toBeInstanceOf(AllEndpointsFailedError);
    expect(counts['a']).toBe(1);
    expect(counts['b']).toBe(0);
  });
});

describe('bastion transport: terminal failures', () => {
  it('throws AllEndpointsFailedError with the full attempt history', async () => {
    const { transport } = transportOver(
      {
        a: () => {
          throw new TypeError('fetch failed');
        },
        b: () => {
          throw new HttpResponseError('http://b.local', 500);
        },
      },
      { retry: { maxAttempts: 2 } },
    );
    const error = (await transport({ payload: GET_SLOT_PAYLOAD }).catch(
      (e: unknown) => e,
    )) as AllEndpointsFailedError;
    expect(error).toBeInstanceOf(AllEndpointsFailedError);
    expect(error.attempts).toHaveLength(2);
    expect(error.attempts.map((a) => a.endpoint)).toEqual(['a', 'b']);
    expect(error.attempts[1]).toMatchObject({ kind: 'http', httpStatus: 500 });
    expect(error.message).toContain('getSlot');
    expect(error.message).toContain('b');
  });

  it('throws RateLimitedError when every endpoint is rate-limiting', async () => {
    const { transport } = transportOver(
      {
        a: () => {
          throw new HttpResponseError('http://a.local', 429, 5_000);
        },
        b: () => {
          throw new HttpResponseError('http://b.local', 429, 5_000);
        },
      },
      { retry: { maxAttempts: 2, overallDeadlineMs: 300 } },
    );
    const error = (await transport({ payload: GET_SLOT_PAYLOAD }).catch(
      (e: unknown) => e,
    )) as RateLimitedError;
    expect(error).toBeInstanceOf(RateLimitedError);
    expect(error.retryAfterMs).toBeGreaterThan(0);
  });

  it('waits out a short cooldown inside the deadline instead of failing', async () => {
    const { transport } = transportOver(
      {
        a: ({ invocation }) => {
          if (invocation === 1) throw new HttpResponseError('http://a.local', 429, 60);
          return envelope('recovered after cooldown');
        },
      },
      { retry: { maxAttempts: 3, overallDeadlineMs: 2_000 } },
    );
    const result = await transport<{ result: string }>({ payload: GET_SLOT_PAYLOAD });
    expect(result.result).toBe('recovered after cooldown');
  });

  it('throws DeadlineExceededError when the budget burns out', async () => {
    const { transport } = transportOver(
      {
        a: ({ signal }) => delayed(10_000, envelope('never'), signal),
      },
      { retry: { maxAttempts: 5, perAttemptTimeoutMs: 80, overallDeadlineMs: 200 } },
    );
    const error = await transport({ payload: GET_SLOT_PAYLOAD }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DeadlineExceededError);
  });

  it('propagates caller aborts immediately without retries', async () => {
    const controller = new AbortController();
    const { transport, counts } = transportOver({
      a: ({ signal }) => delayed(5_000, envelope('never'), signal),
      b: () => envelope('should not failover on abort'),
    });
    const pending = transport({ payload: GET_SLOT_PAYLOAD, signal: controller.signal });
    setTimeout(() => controller.abort(new Error('user cancelled')), 20);
    await expect(pending).rejects.toThrow('user cancelled');
    expect(counts['b']).toBe(0);
  });
});

describe('bastion transport: batch payloads', () => {
  it('treats fully-read batches as idempotent (retries allowed)', async () => {
    const { transport } = transportOver({
      a: () => {
        throw new TypeError('fetch failed');
      },
      b: () => [envelope(1n), envelope(2n)],
    });
    const result = await transport<unknown[]>({
      payload: [GET_SLOT_PAYLOAD, { ...GET_SLOT_PAYLOAD, id: 2 }],
    });
    expect(result).toHaveLength(2);
  });

  it('retries batches containing sends but never hedges them', async () => {
    const { transport, counts } = transportOver(
      {
        a: ({ signal }) => delayed(100, envelope('slow'), signal),
        b: () => [envelope('fast'), envelope('hedge must not fire')],
      },
      { hedging: { enabled: true, delayMs: 5 } },
    );
    const result = await transport<{ result: string }>({
      payload: [GET_SLOT_PAYLOAD, SEND_TX_PAYLOAD],
    });
    expect(result.result).toBe('slow'); // primary answered; no hedge raced it
    expect(counts['b']).toBe(0);
  });

  it('treats batches containing unknown payloads as non-retryable', async () => {
    const { transport, counts } = transportOver({
      a: () => {
        throw new TypeError('fetch failed');
      },
      b: () => envelope('unreachable'),
    });
    await expect(
      transport({ payload: [GET_SLOT_PAYLOAD, { weird: true }] }),
    ).rejects.toBeInstanceOf(AllEndpointsFailedError);
    expect(counts['b']).toBe(0);
  });
});
