import { describe, expect, it } from 'vitest';

import { DEFAULT_HEALTH_CONFIG, EndpointHealth, EwmaTracker, OutcomeWindow } from '../src/health';

describe('EwmaTracker', () => {
  it('starts at the first sample and smooths subsequent ones', () => {
    const tracker = new EwmaTracker(0.5);
    expect(tracker.get()).toBeUndefined();
    tracker.update(100);
    expect(tracker.get()).toBe(100);
    tracker.update(200);
    expect(tracker.get()).toBe(150);
  });
});

describe('OutcomeWindow', () => {
  it('is optimistic before any data', () => {
    expect(new OutcomeWindow(10).successRate()).toBe(1);
  });

  it('computes the rate over the window and evicts old outcomes', () => {
    const window = new OutcomeWindow(4);
    window.record(true);
    window.record(true);
    window.record(false);
    window.record(false);
    expect(window.successRate()).toBe(0.5);
    // Pushes out one of the early successes.
    window.record(false);
    expect(window.successRate()).toBe(0.25);
    expect(window.sampleCount()).toBe(4);
  });
});

describe('EndpointHealth', () => {
  it('scores a fresh endpoint optimistically', () => {
    const health = new EndpointHealth();
    expect(health.score(undefined)).toBe(1);
  });

  it('penalizes failures and recovers with successes', () => {
    const health = new EndpointHealth();
    for (let i = 0; i < 10; i++) health.recordFailure(50);
    const failingScore = health.score(undefined);
    expect(failingScore).toBeLessThan(0.6);
    for (let i = 0; i < 50; i++) health.recordSuccess(50);
    expect(health.score(undefined)).toBeGreaterThan(failingScore);
    expect(health.consecutiveFailures).toBe(0);
  });

  it('penalizes high latency', () => {
    const fast = new EndpointHealth();
    const slow = new EndpointHealth();
    fast.recordSuccess(20);
    slow.recordSuccess(DEFAULT_HEALTH_CONFIG.latencyFloorMs * 2);
    expect(fast.score(undefined)).toBeGreaterThan(slow.score(undefined));
  });

  it('tracks the highest observed slot only', () => {
    const health = new EndpointHealth();
    health.observeSlot(100n);
    health.observeSlot(90n);
    expect(health.lastSlot).toBe(100n);
  });

  it('penalizes slot lag beyond the threshold (fast-but-stale detection)', () => {
    const health = new EndpointHealth();
    health.recordSuccess(10); // fast and successful...
    health.observeSlot(1_000n); // ...but far behind the pool tip
    const freshScore = health.score(1_000n);
    const laggedScore = health.score(1_000n + 60n);
    expect(health.slotLag(1_060n)).toBe(60n);
    expect(laggedScore).toBeLessThan(freshScore);
    // Within the threshold there is no penalty.
    expect(health.score(1_000n + 10n)).toBe(freshScore);
  });

  it('treats a pool max behind our own slot as zero lag', () => {
    const health = new EndpointHealth();
    health.observeSlot(500n);
    expect(health.slotLag(400n)).toBe(0n);
  });
});
