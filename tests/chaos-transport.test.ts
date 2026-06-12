import type { RpcTransport } from '@solana/kit';
import { describe, expect, it } from 'vitest';

import { HttpResponseError, MalformedResponseError } from '../src/http';
import { chaosTransport } from '../src/testing';

const okTransport: RpcTransport = (async () => ({
  id: 1,
  jsonrpc: '2.0',
  result: 'pristine',
})) as RpcTransport;

const PAYLOAD = { id: 1, jsonrpc: '2.0', method: 'getSlot', params: [] };

describe('chaosTransport', () => {
  it('passes through with an empty profile', async () => {
    const transport = chaosTransport(okTransport, {});
    const result = await transport<{ result: string }>({ payload: PAYLOAD });
    expect(result.result).toBe('pristine');
  });

  it('injects connection drops deterministically by seed', async () => {
    const transport = chaosTransport(okTransport, { dropRate: 1 }, { seed: 7 });
    await expect(transport({ payload: PAYLOAD })).rejects.toThrow(/injected connection drop/);
  });

  it('injects latency through the injectable sleep', async () => {
    const sleeps: number[] = [];
    const transport = chaosTransport(
      okTransport,
      { latency: { baseMs: 200, jitterMs: 100 } },
      { sleep: async (ms) => void sleeps.push(ms) },
    );
    await transport({ payload: PAYLOAD });
    expect(sleeps).toHaveLength(1);
    expect(sleeps[0]).toBeGreaterThanOrEqual(100);
    expect(sleeps[0]).toBeLessThanOrEqual(300);
  });

  it('injects 429s with Retry-After on the configured cadence', async () => {
    const transport = chaosTransport(okTransport, {
      rateLimit: { every: 2, retryAfterMs: 5_000 },
    });
    await transport({ payload: PAYLOAD }); // request 1 passes
    const error = await transport({ payload: PAYLOAD }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpResponseError);
    expect((error as HttpResponseError).status).toBe(429);
    expect((error as HttpResponseError).retryAfterMs).toBe(5_000);
  });

  it('injects HTTP errors and malformed bodies', async () => {
    const httpChaos = chaosTransport(okTransport, { httpError: { status: 503, every: 1 } });
    const httpError = await httpChaos({ payload: PAYLOAD }).catch((e: unknown) => e);
    expect(httpError).toBeInstanceOf(HttpResponseError);
    expect((httpError as HttpResponseError).status).toBe(503);

    const malformedChaos = chaosTransport(okTransport, { malformedRate: 1 });
    await expect(malformedChaos({ payload: PAYLOAD })).rejects.toBeInstanceOf(
      MalformedResponseError,
    );
  });

  it('injects method-scoped JSON-RPC error envelopes', async () => {
    const transport = chaosTransport(okTransport, { rpcErrorOnMethods: { getSlot: -32005 } });
    const envelope = await transport<{ error: { code: number } }>({ payload: PAYLOAD });
    expect(envelope.error.code).toBe(-32005);
    // Other methods untouched.
    const other = await transport<{ result: string }>({
      payload: { ...PAYLOAD, method: 'getVersion' },
    });
    expect(other.result).toBe('pristine');
  });

  it('hangs until the caller signal aborts', async () => {
    const transport = chaosTransport(okTransport, { hangRate: 1 });
    const controller = new AbortController();
    const pending = transport({ payload: PAYLOAD, signal: controller.signal });
    setTimeout(() => controller.abort(new Error('attempt timeout fired')), 20);
    await expect(pending).rejects.toThrow('attempt timeout fired');
  });

  it('rejects immediately when hung with an already-aborted signal', async () => {
    const transport = chaosTransport(okTransport, { hangRate: 1 });
    const controller = new AbortController();
    controller.abort();
    await expect(transport({ payload: PAYLOAD, signal: controller.signal })).rejects.toThrow();
  });
});
