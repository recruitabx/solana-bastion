/** Shared test scaffolding: capturing event buses and pools with scriptable fake transports. */
import type { RpcTransport } from '@solana/kit';

import { createEventBus, type BastionEvent, type EventBus } from '../src/events';
import { EndpointPool, type EndpointPoolConfig } from '../src/pool';

export function capturingBus(): { bus: EventBus; events: BastionEvent[] } {
  const bus = createEventBus();
  const events: BastionEvent[] = [];
  bus.on((event) => events.push(event));
  return { bus, events };
}

export function envelope(result: unknown): { id: number; jsonrpc: '2.0'; result: unknown } {
  return { id: 1, jsonrpc: '2.0', result };
}

export const GET_SLOT_PAYLOAD = { id: 1, jsonrpc: '2.0', method: 'getSlot', params: [] };
export const SEND_TX_PAYLOAD = {
  id: 1,
  jsonrpc: '2.0',
  method: 'sendTransaction',
  params: ['AAAA', { encoding: 'base64' }],
};

export type FakeBehavior = (call: {
  payload: unknown;
  signal?: AbortSignal;
  invocation: number;
}) => Promise<unknown> | unknown;

/**
 * Builds a pool whose endpoints are driven by scriptable fake transports.
 * Behaviors receive a per-endpoint invocation counter; throw to fail, return to succeed.
 */
export function fakePool(
  behaviors: Record<string, FakeBehavior>,
  options: Partial<Omit<EndpointPoolConfig, 'endpoints' | 'transportFactory' | 'bus'>> & {
    bus?: EventBus;
  } = {},
): { pool: EndpointPool; bus: EventBus; events: BastionEvent[]; counts: Record<string, number> } {
  const { bus, events } = options.bus
    ? { bus: options.bus, events: [] as BastionEvent[] }
    : capturingBus();
  const counts: Record<string, number> = {};
  const labels = Object.keys(behaviors);
  const pool = new EndpointPool({
    endpoints: labels.map((label) => ({ url: `http://${label}.local`, label })),
    bus,
    transportFactory: ({ label }): RpcTransport => {
      counts[label] = 0;
      const behave = behaviors[label]!;
      return async <TResponse>(call: { payload: unknown; signal?: AbortSignal }) => {
        counts[label] = (counts[label] ?? 0) + 1;
        return (await behave({ ...call, invocation: counts[label]! })) as TResponse;
      };
    },
    random: options.random ?? (() => 0.0001),
    ...(options.now ? { now: options.now } : {}),
    ...(options.strategy ? { strategy: options.strategy } : {}),
    ...(options.health ? { health: options.health } : {}),
    ...(options.breaker ? { breaker: options.breaker } : {}),
  });
  return { pool, bus, events, counts };
}

export function delayed<T>(ms: number, value: T, signal?: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(value), ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      },
      { once: true },
    );
  });
}
