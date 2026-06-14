import { describe, expect, it } from 'vitest';

import { BastionConfigError } from '../src/errors';
import { EndpointPool, normalizeEndpoint } from '../src/pool';
import { capturingBus, fakePool } from './helpers';

describe('normalizeEndpoint', () => {
  it('wraps bare URLs', () => {
    expect(normalizeEndpoint('http://x')).toEqual({ url: 'http://x' });
    expect(normalizeEndpoint({ url: 'http://x', weight: 2 })).toEqual({
      url: 'http://x',
      weight: 2,
    });
  });
});

describe('EndpointPool construction', () => {
  it('rejects empty pools with a helpful message', () => {
    const { bus } = capturingBus();
    expect(() => new EndpointPool({ endpoints: [], bus })).toThrow(BastionConfigError);
  });

  it('rejects invalid URLs and non-positive weights', () => {
    const { bus } = capturingBus();
    expect(() => new EndpointPool({ endpoints: ['not a url'], bus })).toThrow(/invalid URL/);
    expect(
      () => new EndpointPool({ endpoints: [{ url: 'http://x.local', weight: 0 }], bus }),
    ).toThrow(/weight/);
  });

  it('derives labels from hosts and de-duplicates collisions', () => {
    const { bus } = capturingBus();
    const pool = new EndpointPool({
      endpoints: ['http://same.host', 'http://same.host/path2'],
      bus,
    });
    const labels = pool.endpoints.map((e) => e.label);
    expect(labels[0]).toBe('same.host');
    expect(labels[1]).not.toBe('same.host');
  });

  it('derives ws URLs from http URLs', () => {
    const { bus } = capturingBus();
    const pool = new EndpointPool({
      endpoints: [
        'http://a.local',
        'https://b.local',
        { url: 'https://c.local', wsUrl: 'wss://w' },
      ],
      bus,
    });
    expect(pool.endpoints[0]!.wsUrl).toBe('ws://a.local/');
    expect(pool.endpoints[1]!.wsUrl).toBe('wss://b.local/');
    expect(pool.endpoints[2]!.wsUrl).toBe('wss://w');
  });
});

describe('selection strategies', () => {
  it('primary-with-failover preserves configured order', () => {
    const { pool } = fakePool(
      { a: () => 1, b: () => 1, c: () => 1 },
      {
        strategy: 'primary-with-failover',
      },
    );
    expect(pool.selectionOrder().map((e) => e.label)).toEqual(['a', 'b', 'c']);
  });

  it('round-robin rotates the head', () => {
    const { pool } = fakePool({ a: () => 1, b: () => 1, c: () => 1 }, { strategy: 'round-robin' });
    expect(pool.selectionOrder().map((e) => e.label)[0]).toBe('a');
    expect(pool.selectionOrder().map((e) => e.label)[0]).toBe('b');
    expect(pool.selectionOrder().map((e) => e.label)[0]).toBe('c');
    expect(pool.selectionOrder().map((e) => e.label)[0]).toBe('a');
  });

  it('lowest-latency prefers measured-fast endpoints, giving unmeasured ones first shot', () => {
    const { pool } = fakePool(
      { a: () => 1, b: () => 1, c: () => 1 },
      {
        strategy: 'lowest-latency',
      },
    );
    const [a, b] = [pool.endpoints[0]!, pool.endpoints[1]!];
    pool.reportSuccess(a, 500);
    pool.reportSuccess(b, 20);
    // c has no data yet: it sorts first to earn a measurement; then b (fast), then a (slow).
    expect(pool.selectionOrder().map((e) => e.label)).toEqual(['c', 'b', 'a']);
  });

  it('weighted-health avoids unhealthy endpoints', () => {
    const { pool } = fakePool(
      { a: () => 1, b: () => 1 },
      { strategy: 'weighted-health', random: () => 0.9 },
    );
    const a = pool.endpoints[0]!;
    for (let i = 0; i < 20; i++) pool.reportFailure(a, 'network', 10);
    // With a's score crushed, b should dominate the draw even at high random values.
    const order = pool.selectionOrder().map((e) => e.label);
    expect(order[0]).toBe('b');
  });

  it('weighted-health respects explicit weights', () => {
    const { bus } = capturingBus();
    const pool = new EndpointPool({
      endpoints: [
        { url: 'http://heavy.local', label: 'heavy', weight: 1_000 },
        { url: 'http://light.local', label: 'light', weight: 1 },
      ],
      bus,
      random: () => 0.5,
    });
    expect(pool.selectionOrder().map((e) => e.label)[0]).toBe('heavy');
  });

  it('excludes endpoints whose breaker is open', () => {
    const { pool } = fakePool({ a: () => 1, b: () => 1 });
    const a = pool.endpoints[0]!;
    for (let i = 0; i < 3; i++) pool.reportFailure(a, 'network', 10);
    expect(pool.selectionOrder().map((e) => e.label)).toEqual(['b']);
  });

  it('honors the excluding set', () => {
    const { pool } = fakePool({ a: () => 1, b: () => 1 });
    expect(pool.selectionOrder(new Set([0])).map((e) => e.label)).toEqual(['b']);
  });
});

describe('failure accounting', () => {
  it('rate limits suspend instead of tripping the breaker', () => {
    const { pool } = fakePool({ a: () => 1 });
    const a = pool.endpoints[0]!;
    for (let i = 0; i < 10; i++) pool.reportFailure(a, 'rate-limit', 5, { retryAfterMs: 2_000 });
    expect(a.breaker.state()).toBe('closed');
    expect(a.breaker.suspendedForMs()).toBeGreaterThan(0);
    expect(pool.selectionOrder()).toEqual([]);
    expect(pool.earliestAvailabilityMs()).toBeGreaterThan(0);
  });

  it('aborted attempts do not count against health or totals', () => {
    const { pool } = fakePool({ a: () => 1 });
    const a = pool.endpoints[0]!;
    pool.reportFailure(a, 'aborted', 5);
    const snapshot = pool.snapshot().endpoints[0]!;
    expect(snapshot.totalRequests).toBe(0);
    expect(snapshot.failedRequests).toBe(0);
    expect(a.health.successRate).toBe(1);
  });

  it('emits endpoint state transitions on the bus', () => {
    const { pool, events } = fakePool({ a: () => 1 });
    const a = pool.endpoints[0]!;
    pool.reportSuccess(a, 10);
    for (let i = 0; i < 3; i++) pool.reportFailure(a, 'network', 10);
    const states = events.flatMap((e) => (e.type === 'endpoint:state' ? [e.state] : []));
    expect(states[0]).toBe('healthy');
    expect(states).toContain('down');
    const breakerEvents = events.flatMap((e) => (e.type === 'breaker' ? [e.state] : []));
    expect(breakerEvents).toContain('open');
  });
});

describe('snapshot', () => {
  it('reports per-endpoint health, slots, and counters', () => {
    const { pool } = fakePool({ a: () => 1, b: () => 1 });
    const [a, b] = [pool.endpoints[0]!, pool.endpoints[1]!];
    pool.reportSuccess(a, 25);
    pool.observeSlot(a, 1_500n);
    pool.reportFailure(b, 'http', 90);
    pool.observeSlot(b, 1_400n);
    const snapshot = pool.snapshot();
    expect(snapshot.maxSlot).toBe(1_500n);
    const [sa, sb] = snapshot.endpoints;
    expect(sa!.state).toBe('healthy');
    expect(sa!.ewmaLatencyMs).toBe(25);
    expect(sa!.totalRequests).toBe(1);
    expect(sb!.slotLag).toBe(100n);
    expect(sb!.failedRequests).toBe(1);
  });
});
