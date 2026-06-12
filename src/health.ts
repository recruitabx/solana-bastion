/**
 * Per-endpoint health accounting: EWMA latency, windowed success rate, and slot lag.
 *
 * Slot lag is the detail that naive health checks miss: an endpoint can answer quickly and
 * still be many slots behind the cluster, silently serving stale reads. Bastion tracks the
 * highest slot seen across the pool (captured passively from `context.slot` in responses and
 * from active probes) and penalizes endpoints that fall behind it.
 */

export type HealthConfig = Readonly<{
  /** EWMA smoothing factor in (0, 1]; higher reacts faster. */
  ewmaAlpha: number;
  /** Sliding window size (number of outcomes) for the success rate. */
  windowSize: number;
  /** Slots behind the pool max before an endpoint starts losing health score. */
  slotLagThreshold: number;
  /** Latency (ms) at which the latency component of the score reaches zero. */
  latencyFloorMs: number;
}>;

export const DEFAULT_HEALTH_CONFIG: HealthConfig = {
  ewmaAlpha: 0.3,
  windowSize: 50,
  slotLagThreshold: 25,
  latencyFloorMs: 2_000,
};

export class EwmaTracker {
  #value: number | undefined;
  readonly #alpha: number;

  constructor(alpha: number) {
    this.#alpha = alpha;
  }

  update(sample: number): void {
    this.#value =
      this.#value === undefined ? sample : this.#alpha * sample + (1 - this.#alpha) * this.#value;
  }

  get(): number | undefined {
    return this.#value;
  }
}

/** Fixed-size ring buffer of success/failure outcomes. */
export class OutcomeWindow {
  readonly #buffer: Uint8Array;
  #index = 0;
  #count = 0;
  #successes = 0;

  constructor(size: number) {
    this.#buffer = new Uint8Array(size);
  }

  record(success: boolean): void {
    if (this.#count === this.#buffer.length) {
      const evicted = this.#buffer[this.#index];
      if (evicted === 1) this.#successes -= 1;
    } else {
      this.#count += 1;
    }
    this.#buffer[this.#index] = success ? 1 : 0;
    if (success) this.#successes += 1;
    this.#index = (this.#index + 1) % this.#buffer.length;
  }

  /** Success rate over the window; optimistic (1) until there is data. */
  successRate(): number {
    return this.#count === 0 ? 1 : this.#successes / this.#count;
  }

  sampleCount(): number {
    return this.#count;
  }
}

export class EndpointHealth {
  readonly #config: HealthConfig;
  readonly #latency: EwmaTracker;
  readonly #outcomes: OutcomeWindow;
  #lastSlot: bigint | undefined;
  #consecutiveFailures = 0;

  constructor(config: HealthConfig = DEFAULT_HEALTH_CONFIG) {
    this.#config = config;
    this.#latency = new EwmaTracker(config.ewmaAlpha);
    this.#outcomes = new OutcomeWindow(config.windowSize);
  }

  recordSuccess(latencyMs: number): void {
    this.#latency.update(latencyMs);
    this.#outcomes.record(true);
    this.#consecutiveFailures = 0;
  }

  recordFailure(latencyMs?: number): void {
    if (latencyMs !== undefined) this.#latency.update(latencyMs);
    this.#outcomes.record(false);
    this.#consecutiveFailures += 1;
  }

  observeSlot(slot: bigint): void {
    if (this.#lastSlot === undefined || slot > this.#lastSlot) this.#lastSlot = slot;
  }

  get ewmaLatencyMs(): number | undefined {
    return this.#latency.get();
  }

  get successRate(): number {
    return this.#outcomes.successRate();
  }

  get consecutiveFailures(): number {
    return this.#consecutiveFailures;
  }

  get lastSlot(): bigint | undefined {
    return this.#lastSlot;
  }

  slotLag(poolMaxSlot: bigint | undefined): bigint | undefined {
    if (poolMaxSlot === undefined || this.#lastSlot === undefined) return undefined;
    return poolMaxSlot > this.#lastSlot ? poolMaxSlot - this.#lastSlot : 0n;
  }

  /**
   * True when the endpoint is so far behind the pool tip (threshold + 50 slots) that serving
   * reads from it would return materially stale state. Such endpoints are demoted to
   * failover-only by the selection strategies, not merely down-scored.
   */
  severelyStale(poolMaxSlot: bigint | undefined): boolean {
    const lag = this.slotLag(poolMaxSlot);
    return lag !== undefined && lag >= BigInt(this.#config.slotLagThreshold + 50);
  }

  /**
   * Composite score in [0, 1]: 50% success rate, 30% latency, 20% slot freshness.
   * Unknown components score optimistically so new endpoints get traffic and earn real data.
   */
  score(poolMaxSlot: bigint | undefined): number {
    const successComponent = this.successRate;

    const ewma = this.ewmaLatencyMs;
    const latencyComponent =
      ewma === undefined ? 1 : Math.max(0, 1 - ewma / this.#config.latencyFloorMs);

    const lag = this.slotLag(poolMaxSlot);
    let slotComponent = 1;
    if (lag !== undefined) {
      const threshold = BigInt(this.#config.slotLagThreshold);
      if (lag > threshold) {
        // Linear falloff: zero once an endpoint is `threshold + 50` slots behind.
        const excess = Number(lag - threshold);
        slotComponent = Math.max(0, 1 - excess / 50);
      }
    }

    return 0.5 * successComponent + 0.3 * latencyComponent + 0.2 * slotComponent;
  }
}
