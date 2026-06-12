import { describe, expect, it } from 'vitest';

import {
  attemptSignal,
  Deadline,
  fullJitterDelayMs,
  isAbortError,
  sleep,
} from '../src/backoff';

describe('fullJitterDelayMs', () => {
  it('scales exponentially with the attempt number', () => {
    const config = { baseMs: 100, maxMs: 10_000 };
    expect(fullJitterDelayMs(0, config, () => 1)).toBe(100);
    expect(fullJitterDelayMs(1, config, () => 1)).toBe(200);
    expect(fullJitterDelayMs(3, config, () => 1)).toBe(800);
  });

  it('caps the delay at maxMs', () => {
    expect(fullJitterDelayMs(10, { baseMs: 100, maxMs: 1_500 }, () => 1)).toBe(1_500);
  });

  it('applies full jitter (random fraction of the cap)', () => {
    expect(fullJitterDelayMs(2, { baseMs: 100, maxMs: 10_000 }, () => 0.5)).toBe(200);
    expect(fullJitterDelayMs(2, { baseMs: 100, maxMs: 10_000 }, () => 0)).toBe(0);
  });
});

describe('Deadline', () => {
  it('tracks remaining time against an injectable clock', () => {
    let time = 1_000;
    const deadline = new Deadline(500, () => time);
    expect(deadline.remainingMs()).toBe(500);
    expect(deadline.exceeded()).toBe(false);
    time += 400;
    expect(deadline.remainingMs()).toBe(100);
    time += 200;
    expect(deadline.remainingMs()).toBe(0);
    expect(deadline.exceeded()).toBe(true);
  });
});

describe('sleep', () => {
  it('resolves after the given time', async () => {
    const start = Date.now();
    await sleep(20);
    expect(Date.now() - start).toBeGreaterThanOrEqual(15);
  });

  it('rejects when the signal aborts mid-sleep', async () => {
    const controller = new AbortController();
    const pending = sleep(5_000, controller.signal);
    controller.abort();
    await expect(pending).rejects.toThrow();
  });

  it('rejects immediately when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(sleep(10, controller.signal)).rejects.toThrow();
  });
});

describe('attemptSignal', () => {
  it('aborts after the timeout and reports timedOut', async () => {
    const { signal, cleanup, timedOut } = attemptSignal(10);
    expect(timedOut()).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(signal.aborted).toBe(true);
    expect(timedOut()).toBe(true);
    cleanup();
  });

  it('propagates an outer abort without marking timedOut', () => {
    const outer = new AbortController();
    const { signal, cleanup, timedOut } = attemptSignal(5_000, outer.signal);
    outer.abort();
    expect(signal.aborted).toBe(true);
    expect(timedOut()).toBe(false);
    cleanup();
  });

  it('propagates an already-aborted outer signal', () => {
    const outer = new AbortController();
    outer.abort();
    const { signal, cleanup } = attemptSignal(5_000, outer.signal);
    expect(signal.aborted).toBe(true);
    cleanup();
  });
});

describe('isAbortError', () => {
  it('recognizes DOMException abort errors only', () => {
    expect(isAbortError(new DOMException('x', 'AbortError'))).toBe(true);
    expect(isAbortError(new DOMException('x', 'TimeoutError'))).toBe(false);
    expect(isAbortError(new Error('AbortError'))).toBe(false);
  });
});
