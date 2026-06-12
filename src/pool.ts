import type { RpcTransport } from '@solana/kit';

import { CircuitBreaker, DEFAULT_BREAKER_CONFIG, type BreakerConfig } from './breaker';
import { BastionConfigError } from './errors';
import type { EndpointHealthState, EventBus, FailureKind } from './events';
import { DEFAULT_HEALTH_CONFIG, EndpointHealth, type HealthConfig } from './health';
import { createEndpointTransport } from './http';

/** An endpoint can be given as a bare URL or with per-endpoint options. */
export type EndpointInput =
  | string
  | Readonly<{
      url: string;
      /** WebSocket URL for subscriptions; derived from `url` (http -> ws) when omitted. */
      wsUrl?: string;
      /** Relative share of traffic under `weighted-health` selection. Default 1. */
      weight?: number;
      /** Display name in events, errors, and the CLI. Defaults to the URL host. */
      label?: string;
      /** Extra HTTP headers (e.g. provider auth). */
      headers?: Record<string, string>;
    }>;

export type SelectionStrategy =
  | 'weighted-health'
  | 'round-robin'
  | 'lowest-latency'
  | 'primary-with-failover';

export type EndpointRuntime = Readonly<{
  id: number;
  label: string;
  url: string;
  wsUrl: string | undefined;
  weight: number;
  transport: RpcTransport;
  health: EndpointHealth;
  breaker: CircuitBreaker;
}>;

export type EndpointSnapshot = Readonly<{
  label: string;
  url: string;
  state: EndpointHealthState;
  score: number;
  ewmaLatencyMs: number | undefined;
  successRate: number;
  lastSlot: bigint | undefined;
  slotLag: bigint | undefined;
  breakerState: 'closed' | 'open' | 'half-open';
  suspendedForMs: number;
  totalRequests: number;
  failedRequests: number;
}>;

export type PoolSnapshot = Readonly<{
  strategy: SelectionStrategy;
  maxSlot: bigint | undefined;
  endpoints: readonly EndpointSnapshot[];
}>;

export type EndpointPoolConfig = Readonly<{
  endpoints: readonly EndpointInput[];
  strategy?: SelectionStrategy;
  health?: Partial<HealthConfig>;
  breaker?: Partial<BreakerConfig>;
  bus: EventBus;
  /** Builds the per-endpoint transport; injectable for tests and chaos wrapping. */
  transportFactory?: (endpoint: {
    url: string;
    headers?: Record<string, string>;
    label: string;
  }) => RpcTransport;
  random?: () => number;
  now?: () => number;
}>;

export function normalizeEndpoint(input: EndpointInput): Exclude<EndpointInput, string> {
  return typeof input === 'string' ? { url: input } : input;
}

function deriveWsUrl(httpUrl: string): string | undefined {
  const url = new URL(httpUrl); // already validated by the pool constructor
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
  url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:';
  return url.toString();
}

export class EndpointPool {
  readonly endpoints: readonly EndpointRuntime[];
  readonly strategy: SelectionStrategy;
  readonly #bus: EventBus;
  readonly #random: () => number;
  readonly #now: () => number;
  readonly #lastState: Map<number, EndpointHealthState> = new Map();
  readonly #totals: Map<number, { failed: number; total: number }> = new Map();
  #roundRobinCursor = 0;

  constructor(config: EndpointPoolConfig) {
    if (config.endpoints.length === 0) {
      throw new BastionConfigError(
        'At least one RPC endpoint is required. Pass endpoints: ["https://..."].',
      );
    }
    this.strategy = config.strategy ?? 'weighted-health';
    this.#bus = config.bus;
    this.#random = config.random ?? Math.random;
    this.#now = config.now ?? Date.now;
    const healthConfig: HealthConfig = { ...DEFAULT_HEALTH_CONFIG, ...config.health };
    const breakerConfig: BreakerConfig = { ...DEFAULT_BREAKER_CONFIG, ...config.breaker };
    const seenLabels = new Set<string>();

    this.endpoints = config.endpoints.map((input, id) => {
      const endpoint = normalizeEndpoint(input);
      let parsed: URL;
      try {
        parsed = new URL(endpoint.url);
      } catch {
        throw new BastionConfigError(`Endpoint ${id} has an invalid URL: ${endpoint.url}`);
      }
      const weight = endpoint.weight ?? 1;
      if (!(weight > 0)) {
        throw new BastionConfigError(`Endpoint ${endpoint.url} has non-positive weight ${weight}`);
      }
      let label = endpoint.label ?? parsed.host;
      while (seenLabels.has(label)) label = `${label}#${id}`;
      seenLabels.add(label);

      const transportFactory =
        config.transportFactory ??
        ((target: { url: string; headers?: Record<string, string> }) =>
          createEndpointTransport(target));
      const factoryInput: { url: string; headers?: Record<string, string>; label: string } = {
        url: endpoint.url,
        label,
      };
      if (endpoint.headers) factoryInput.headers = endpoint.headers;

      const breaker = new CircuitBreaker(breakerConfig, this.#now, (state) => {
        this.#bus.emit({ type: 'breaker', endpoint: label, state, at: this.#now() });
      });

      this.#totals.set(id, { failed: 0, total: 0 });
      return {
        id,
        label,
        url: endpoint.url,
        wsUrl: endpoint.wsUrl ?? deriveWsUrl(endpoint.url),
        weight,
        transport: transportFactory(factoryInput),
        health: new EndpointHealth(healthConfig),
        breaker,
      };
    });
  }

  maxSlot(): bigint | undefined {
    let max: bigint | undefined;
    for (const endpoint of this.endpoints) {
      const slot = endpoint.health.lastSlot;
      if (slot !== undefined && (max === undefined || slot > max)) max = slot;
    }
    return max;
  }

  /**
   * Candidate endpoints for a request, best-first per the configured strategy, with endpoints in
   * `excluding` and endpoints whose breaker rejects traffic filtered out.
   */
  selectionOrder(excluding?: ReadonlySet<number>): EndpointRuntime[] {
    const available = this.endpoints.filter(
      (endpoint) => !excluding?.has(endpoint.id) && endpoint.breaker.allowRequest(),
    );
    if (available.length <= 1) return available;
    switch (this.strategy) {
      case 'primary-with-failover':
        return available;
      case 'round-robin': {
        const start = this.#roundRobinCursor % available.length;
        this.#roundRobinCursor += 1;
        return [...available.slice(start), ...available.slice(0, start)];
      }
      case 'lowest-latency': {
        const maxSlot = this.maxSlot();
        const [current, stale] = this.#partitionByStaleness(available);
        const byLatency = (a: EndpointRuntime, b: EndpointRuntime) => {
          // Endpoints without data sort first so they get traffic and earn a measurement.
          const aLatency = a.health.ewmaLatencyMs ?? -1;
          const bLatency = b.health.ewmaLatencyMs ?? -1;
          if (aLatency !== bLatency) return aLatency - bLatency;
          return b.health.score(maxSlot) - a.health.score(maxSlot);
        };
        return [...current.sort(byLatency), ...stale.sort(byLatency)];
      }
      case 'weighted-health': {
        const [current, stale] = this.#partitionByStaleness(available);
        return [...this.#weightedSample(current), ...this.#weightedSample(stale)];
      }
    }
  }

  /**
   * Severely slot-lagged endpoints answer fast but serve stale state. They are demoted to the
   * back of the order: usable as a last resort, never preferred.
   */
  #partitionByStaleness(candidates: EndpointRuntime[]): [EndpointRuntime[], EndpointRuntime[]] {
    const maxSlot = this.maxSlot();
    const current: EndpointRuntime[] = [];
    const stale: EndpointRuntime[] = [];
    for (const endpoint of candidates) {
      (endpoint.health.severelyStale(maxSlot) ? stale : current).push(endpoint);
    }
    return [current, stale];
  }

  /** Roulette-wheel sampling without replacement, proportional to weight x health score. */
  #weightedSample(candidates: EndpointRuntime[]): EndpointRuntime[] {
    const maxSlot = this.maxSlot();
    const remaining = candidates.map((endpoint) => ({
      endpoint,
      // Epsilon keeps zero-scored endpoints drawable as a last resort.
      mass: endpoint.weight * (endpoint.health.score(maxSlot) + 0.01),
    }));
    const ordered: EndpointRuntime[] = [];
    while (remaining.length > 0) {
      const totalMass = remaining.reduce((sum, item) => sum + item.mass, 0);
      let draw = this.#random() * totalMass;
      let pickedIndex = remaining.length - 1;
      for (let i = 0; i < remaining.length; i++) {
        draw -= remaining[i]!.mass;
        if (draw <= 0) {
          pickedIndex = i;
          break;
        }
      }
      ordered.push(remaining[pickedIndex]!.endpoint);
      remaining.splice(pickedIndex, 1);
    }
    return ordered;
  }

  /**
   * When every endpoint is rejecting traffic (breakers open or rate-limit suspensions), how long
   * until the earliest one becomes available again. Used to wait out cooldowns inside a deadline
   * instead of failing immediately.
   */
  earliestAvailabilityMs(excluding?: ReadonlySet<number>): number | undefined {
    let earliest: number | undefined;
    for (const endpoint of this.endpoints) {
      if (excluding?.has(endpoint.id)) continue;
      const wait = Math.max(endpoint.breaker.openForMs(), endpoint.breaker.suspendedForMs());
      if (earliest === undefined || wait < earliest) earliest = wait;
    }
    return earliest;
  }

  reportSuccess(endpoint: EndpointRuntime, latencyMs: number): void {
    endpoint.health.recordSuccess(latencyMs);
    endpoint.breaker.onSuccess();
    const totals = this.#totals.get(endpoint.id)!;
    totals.total += 1;
    this.#emitStateIfChanged(endpoint);
  }

  reportFailure(
    endpoint: EndpointRuntime,
    kind: FailureKind,
    latencyMs: number,
    options?: { retryAfterMs?: number },
  ): void {
    const totals = this.#totals.get(endpoint.id)!;
    totals.total += 1;
    totals.failed += 1;
    if (kind === 'rate-limit') {
      // A 429 is the endpoint protecting itself, not failing: pause, do not punish.
      endpoint.breaker.suspend(options?.retryAfterMs ?? 1_000);
      endpoint.health.recordFailure(latencyMs);
    } else if (kind === 'aborted') {
      // The caller cancelled; says nothing about endpoint health.
      totals.failed -= 1;
      totals.total -= 1;
      return;
    } else {
      endpoint.health.recordFailure(latencyMs);
      endpoint.breaker.onFailure();
    }
    this.#emitStateIfChanged(endpoint);
  }

  observeSlot(endpoint: EndpointRuntime, slot: bigint): void {
    endpoint.health.observeSlot(slot);
  }

  #stateOf(endpoint: EndpointRuntime): EndpointHealthState {
    if (endpoint.breaker.state() === 'open') return 'down';
    if (endpoint.breaker.suspendedForMs() > 0) return 'cooldown';
    if (endpoint.health.score(this.maxSlot()) < 0.5) return 'degraded';
    return 'healthy';
  }

  #emitStateIfChanged(endpoint: EndpointRuntime): void {
    const state = this.#stateOf(endpoint);
    if (this.#lastState.get(endpoint.id) !== state) {
      this.#lastState.set(endpoint.id, state);
      this.#bus.emit({ type: 'endpoint:state', endpoint: endpoint.label, state, at: this.#now() });
    }
  }

  snapshot(): PoolSnapshot {
    const maxSlot = this.maxSlot();
    return {
      strategy: this.strategy,
      maxSlot,
      endpoints: this.endpoints.map((endpoint) => {
        const totals = this.#totals.get(endpoint.id)!;
        return {
          label: endpoint.label,
          url: endpoint.url,
          state: this.#stateOf(endpoint),
          score: endpoint.health.score(maxSlot),
          ewmaLatencyMs: endpoint.health.ewmaLatencyMs,
          successRate: endpoint.health.successRate,
          lastSlot: endpoint.health.lastSlot,
          slotLag: endpoint.health.slotLag(maxSlot),
          breakerState: endpoint.breaker.state(),
          suspendedForMs: endpoint.breaker.suspendedForMs(),
          totalRequests: totals.total,
          failedRequests: totals.failed,
        };
      }),
    };
  }
}
