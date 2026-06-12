/**
 * Per-endpoint circuit breaker.
 *
 * closed -> open: after `failureThreshold` consecutive failures.
 * open -> half-open: after a cooldown that doubles per consecutive trip (with a cap).
 * half-open: admits a limited number of probe requests; one success closes the breaker,
 * one failure re-opens it with a longer cooldown.
 *
 * Rate limiting (HTTP 429) is handled as a SUSPENSION, not a failure: the endpoint is healthy,
 * it is telling us to back off. Suspensions honor Retry-After when provided and do not count
 * toward the failure threshold or grow the trip count.
 */

export type BreakerConfig = Readonly<{
  /** Consecutive failures before the breaker opens. */
  failureThreshold: number;
  /** First open-state cooldown in milliseconds. */
  cooldownMs: number;
  /** Cap for the exponentially growing cooldown. */
  maxCooldownMs: number;
  /** Number of trial requests admitted while half-open. */
  halfOpenProbes: number;
}>;

export const DEFAULT_BREAKER_CONFIG: BreakerConfig = {
  failureThreshold: 3,
  cooldownMs: 1_000,
  maxCooldownMs: 30_000,
  halfOpenProbes: 1,
};

export type BreakerStateName = 'closed' | 'open' | 'half-open';

export class CircuitBreaker {
  readonly #config: BreakerConfig;
  readonly #now: () => number;
  #state: BreakerStateName = 'closed';
  #consecutiveFailures = 0;
  #trips = 0;
  #openedUntil = 0;
  #suspendedUntil = 0;
  #halfOpenInFlight = 0;
  #onStateChange: ((state: BreakerStateName) => void) | undefined;

  constructor(
    config: BreakerConfig = DEFAULT_BREAKER_CONFIG,
    now: () => number = Date.now,
    onStateChange?: (state: BreakerStateName) => void,
  ) {
    this.#config = config;
    this.#now = now;
    this.#onStateChange = onStateChange;
  }

  #transition(state: BreakerStateName): void {
    if (this.#state !== state) {
      this.#state = state;
      this.#onStateChange?.(state);
    }
  }

  /** Current state, advancing open -> half-open when the cooldown has elapsed. */
  state(): BreakerStateName {
    if (this.#state === 'open' && this.#now() >= this.#openedUntil) {
      this.#transition('half-open');
      this.#halfOpenInFlight = 0;
    }
    return this.#state;
  }

  /** Whether a request may be sent to this endpoint right now. */
  allowRequest(): boolean {
    if (this.#now() < this.#suspendedUntil) return false;
    const state = this.state();
    if (state === 'closed') return true;
    if (state === 'open') return false;
    return this.#halfOpenInFlight < this.#config.halfOpenProbes;
  }

  /** Must be called when a request is actually dispatched (tracks half-open probe budget). */
  onRequestStarted(): void {
    if (this.state() === 'half-open') this.#halfOpenInFlight += 1;
  }

  onSuccess(): void {
    this.#consecutiveFailures = 0;
    if (this.state() === 'half-open' || this.#state === 'open') {
      this.#trips = 0;
      this.#transition('closed');
    }
    this.#halfOpenInFlight = 0;
  }

  onFailure(): void {
    this.#consecutiveFailures += 1;
    const state = this.state();
    if (state === 'half-open' || this.#consecutiveFailures >= this.#config.failureThreshold) {
      this.#trip();
    }
  }

  /**
   * A dispatched request was aborted (cancelled hedge or caller abort): release its half-open
   * probe slot so the endpoint cannot get stuck waiting for an outcome that will never come.
   */
  onRequestAborted(): void {
    if (this.#state === 'half-open' && this.#halfOpenInFlight > 0) this.#halfOpenInFlight -= 1;
  }

  #trip(): void {
    this.#trips += 1;
    const cooldown = Math.min(
      this.#config.maxCooldownMs,
      this.#config.cooldownMs * 2 ** (this.#trips - 1),
    );
    this.#openedUntil = this.#now() + cooldown;
    this.#consecutiveFailures = 0;
    this.#halfOpenInFlight = 0;
    this.#transition('open');
  }

  /** Rate-limit pause; does not affect failure accounting. */
  suspend(forMs: number): void {
    this.#suspendedUntil = Math.max(this.#suspendedUntil, this.#now() + forMs);
  }

  suspendedForMs(): number {
    return Math.max(0, this.#suspendedUntil - this.#now());
  }

  /** Milliseconds until an open breaker admits its next probe (0 when not open). */
  openForMs(): number {
    return this.#state === 'open' ? Math.max(0, this.#openedUntil - this.#now()) : 0;
  }
}
