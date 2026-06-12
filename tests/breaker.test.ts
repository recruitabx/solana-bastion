import { describe, expect, it } from 'vitest';

import { CircuitBreaker, type BreakerStateName } from '../src/breaker';

function makeBreaker(overrides: Partial<ConstructorParameters<typeof CircuitBreaker>[0]> = {}) {
  let time = 0;
  const states: BreakerStateName[] = [];
  const breaker = new CircuitBreaker(
    {
      failureThreshold: 3,
      cooldownMs: 1_000,
      maxCooldownMs: 8_000,
      halfOpenProbes: 1,
      ...overrides,
    },
    () => time,
    (state) => states.push(state),
  );
  return { breaker, states, advance: (ms: number) => (time += ms) };
}

describe('CircuitBreaker', () => {
  it('opens after the consecutive failure threshold', () => {
    const { breaker, states } = makeBreaker();
    breaker.onFailure();
    breaker.onFailure();
    expect(breaker.state()).toBe('closed');
    expect(breaker.allowRequest()).toBe(true);
    breaker.onFailure();
    expect(breaker.state()).toBe('open');
    expect(breaker.allowRequest()).toBe(false);
    expect(states).toEqual(['open']);
  });

  it('a success resets the consecutive failure count', () => {
    const { breaker } = makeBreaker();
    breaker.onFailure();
    breaker.onFailure();
    breaker.onSuccess();
    breaker.onFailure();
    breaker.onFailure();
    expect(breaker.state()).toBe('closed');
  });

  it('transitions open -> half-open after the cooldown and admits limited probes', () => {
    const { breaker, advance } = makeBreaker();
    for (let i = 0; i < 3; i++) breaker.onFailure();
    expect(breaker.allowRequest()).toBe(false);
    expect(breaker.openForMs()).toBe(1_000);
    advance(1_001);
    expect(breaker.state()).toBe('half-open');
    expect(breaker.allowRequest()).toBe(true);
    breaker.onRequestStarted();
    // Only one probe allowed.
    expect(breaker.allowRequest()).toBe(false);
  });

  it('closes from half-open on success and resets the cooldown ladder', () => {
    const { breaker, advance, states } = makeBreaker();
    for (let i = 0; i < 3; i++) breaker.onFailure();
    advance(1_001);
    breaker.onRequestStarted();
    breaker.onSuccess();
    expect(breaker.state()).toBe('closed');
    expect(states).toEqual(['open', 'half-open', 'closed']);
    // The ladder reset: a new trip uses the base cooldown again.
    for (let i = 0; i < 3; i++) breaker.onFailure();
    expect(breaker.openForMs()).toBe(1_000);
  });

  it('re-opens from half-open on failure with a doubled, capped cooldown', () => {
    const { breaker, advance } = makeBreaker();
    for (let i = 0; i < 3; i++) breaker.onFailure(); // trip 1: 1000ms
    advance(1_001);
    breaker.onRequestStarted();
    breaker.onFailure(); // trip 2: 2000ms
    expect(breaker.state()).toBe('open');
    expect(breaker.openForMs()).toBe(2_000);
    advance(2_001);
    breaker.onRequestStarted();
    breaker.onFailure(); // trip 3: 4000ms
    expect(breaker.openForMs()).toBe(4_000);
    advance(4_001);
    breaker.onRequestStarted();
    breaker.onFailure(); // trip 4: would be 8000, capped at 8000
    expect(breaker.openForMs()).toBe(8_000);
    advance(8_001);
    breaker.onRequestStarted();
    breaker.onFailure(); // trip 5: cap holds
    expect(breaker.openForMs()).toBe(8_000);
  });

  it('suspension pauses traffic without counting as failure', () => {
    const { breaker, advance } = makeBreaker();
    breaker.suspend(2_000);
    expect(breaker.allowRequest()).toBe(false);
    expect(breaker.state()).toBe('closed');
    expect(breaker.suspendedForMs()).toBe(2_000);
    advance(2_001);
    expect(breaker.allowRequest()).toBe(true);
  });

  it('keeps the longest suspension when suspended twice', () => {
    const { breaker } = makeBreaker();
    breaker.suspend(5_000);
    breaker.suspend(1_000);
    expect(breaker.suspendedForMs()).toBe(5_000);
  });

  it('releases a half-open probe slot when its request aborts', () => {
    const { breaker, advance } = makeBreaker();
    for (let i = 0; i < 3; i++) breaker.onFailure();
    advance(1_001);
    expect(breaker.state()).toBe('half-open');
    breaker.onRequestStarted();
    expect(breaker.allowRequest()).toBe(false);
    breaker.onRequestAborted();
    expect(breaker.allowRequest()).toBe(true);
  });
});
