import { describe, expect, it } from 'vitest';

import {
  createEndpointTransport,
  HttpResponseError,
  MalformedResponseError,
  parseRetryAfterMs,
  type FetchLike,
} from '../src/http';

function fakeFetch(
  status: number,
  body: string,
  headers: Record<string, string> = {},
): { fetch: FetchLike; calls: { url: string; init: Parameters<FetchLike>[1] }[] } {
  const calls: { url: string; init: Parameters<FetchLike>[1] }[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
      text: async () => body,
    };
  };
  return { fetch, calls };
}

describe('parseRetryAfterMs', () => {
  it('parses delta-seconds', () => {
    expect(parseRetryAfterMs('2')).toBe(2_000);
    expect(parseRetryAfterMs('0')).toBe(0);
  });

  it('parses HTTP dates relative to now', () => {
    const now = Date.parse('2026-01-01T00:00:00Z');
    const value = parseRetryAfterMs('Thu, 01 Jan 2026 00:00:05 GMT', () => now);
    expect(value).toBe(5_000);
  });

  it('returns undefined for missing or junk values', () => {
    expect(parseRetryAfterMs(null)).toBeUndefined();
    expect(parseRetryAfterMs('')).toBeUndefined();
    expect(parseRetryAfterMs('soon')).toBeUndefined();
  });
});

describe('createEndpointTransport', () => {
  const payload = { id: 1, jsonrpc: '2.0', method: 'getSlot', params: [] };

  it('POSTs bigint-safe JSON and parses integers as bigints', async () => {
    const { fetch, calls } = fakeFetch(200, '{"jsonrpc":"2.0","id":1,"result":9007199254740993}');
    const transport = createEndpointTransport({ url: 'http://x.local', fetchImpl: fetch });
    const envelope = await transport<{ result: bigint }>({
      payload: { ...payload, params: [123n] },
    });
    // u64-range integers survive with full precision.
    expect(envelope.result).toBe(9007199254740993n);
    expect(calls[0]!.init.body).toContain('123');
    expect(calls[0]!.init.method).toBe('POST');
    expect(calls[0]!.init.headers['content-type']).toBe('application/json');
  });

  it('merges custom headers (e.g. provider auth)', async () => {
    const { fetch, calls } = fakeFetch(200, '{"jsonrpc":"2.0","id":1,"result":1}');
    const transport = createEndpointTransport({
      url: 'http://x.local',
      headers: { 'x-api-key': 'secret' },
      fetchImpl: fetch,
    });
    await transport({ payload });
    expect(calls[0]!.init.headers['x-api-key']).toBe('secret');
  });

  it('throws HttpResponseError with Retry-After on 429', async () => {
    const { fetch } = fakeFetch(429, 'slow down', { 'retry-after': '3' });
    const transport = createEndpointTransport({ url: 'http://x.local', fetchImpl: fetch });
    const error = await transport({ payload }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpResponseError);
    expect((error as HttpResponseError).status).toBe(429);
    expect((error as HttpResponseError).retryAfterMs).toBe(3_000);
  });

  it('throws HttpResponseError on 5xx', async () => {
    const { fetch } = fakeFetch(503, 'nope');
    const transport = createEndpointTransport({ url: 'http://x.local', fetchImpl: fetch });
    const error = await transport({ payload }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpResponseError);
    expect((error as HttpResponseError).status).toBe(503);
    expect((error as HttpResponseError).retryAfterMs).toBeUndefined();
  });

  it('throws MalformedResponseError on unparseable bodies', async () => {
    const { fetch } = fakeFetch(200, 'not json at all');
    const transport = createEndpointTransport({ url: 'http://x.local', fetchImpl: fetch });
    await expect(transport({ payload })).rejects.toBeInstanceOf(MalformedResponseError);
  });
});
