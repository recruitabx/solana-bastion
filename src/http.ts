import type { RpcTransport } from '@solana/kit';
import { parseJsonWithBigInts, stringifyJsonWithBigInts } from '@solana/rpc-spec-types';

/**
 * The per-endpoint HTTP transport.
 *
 * This is Bastion's own minimal JSON-RPC-over-HTTP transport rather than a wrapper around kit's
 * default one, for two reasons the resilience layer needs:
 *
 * 1. Access to the HTTP status code AND response headers on failure, so HTTP 429 can honor
 *    `Retry-After` precisely instead of guessing.
 * 2. Full control of error surfaces so failures classify cleanly (network vs HTTP vs malformed).
 *
 * It preserves the wire-format contract of kit's Solana transport: requests are serialized with
 * `stringifyJsonWithBigInts` (params may contain bigints) and responses are parsed with
 * `parseJsonWithBigInts` so u64-range integers survive with full precision. The full JSON-RPC
 * envelope is returned; kit's API layer is responsible for unwrapping `result` and converting
 * JSON-RPC `error` envelopes into `SolanaError`s.
 */

export type FetchLike = (
  url: string,
  init: {
    body: string;
    headers: Record<string, string>;
    method: 'POST';
    signal?: AbortSignal;
  },
) => Promise<{
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;

export type EndpointTransportConfig = Readonly<{
  url: string;
  headers?: Record<string, string>;
  /** Injectable for tests. Defaults to the global `fetch`. */
  fetchImpl?: FetchLike;
}>;

/** Non-2xx HTTP response. Carries the status and any server-provided Retry-After hint. */
export class HttpResponseError extends Error {
  readonly status: number;
  readonly retryAfterMs: number | undefined;
  constructor(url: string, status: number, retryAfterMs?: number) {
    super(`HTTP ${status} from ${url}`);
    this.name = 'HttpResponseError';
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

/** The endpoint answered 2xx but the body was not parseable JSON-RPC. */
export class MalformedResponseError extends Error {
  constructor(url: string, cause?: unknown) {
    super(`Malformed JSON-RPC response from ${url}`, { cause });
    this.name = 'MalformedResponseError';
  }
}

/** Parses a Retry-After header (delta-seconds or HTTP-date) into milliseconds. */
export function parseRetryAfterMs(
  headerValue: string | null,
  now: () => number = Date.now,
): number | undefined {
  if (headerValue === null || headerValue.trim() === '') return undefined;
  const seconds = Number(headerValue);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1_000);
  const date = Date.parse(headerValue);
  if (!Number.isNaN(date)) return Math.max(0, date - now());
  return undefined;
}

export function createEndpointTransport(config: EndpointTransportConfig): RpcTransport {
  const fetchImpl: FetchLike = config.fetchImpl ?? (fetch as unknown as FetchLike);
  const headers: Record<string, string> = {
    accept: 'application/json',
    'content-type': 'application/json',
    ...config.headers,
  };
  return async function endpointTransport<TResponse>(transportConfig: {
    payload: unknown;
    signal?: AbortSignal;
  }): Promise<TResponse> {
    const body = stringifyJsonWithBigInts(transportConfig.payload);
    const init: Parameters<FetchLike>[1] = { body, headers, method: 'POST' };
    if (transportConfig.signal) init.signal = transportConfig.signal;
    const response = await fetchImpl(config.url, init);
    if (!response.ok) {
      throw new HttpResponseError(
        config.url,
        response.status,
        parseRetryAfterMs(response.headers.get('retry-after')),
      );
    }
    const text = await response.text();
    try {
      return parseJsonWithBigInts(text) as TResponse;
    } catch (cause) {
      throw new MalformedResponseError(config.url, cause);
    }
  };
}
