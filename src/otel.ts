/**
 * `solana-bastion/otel`: OpenTelemetry metrics + traces from Bastion's event stream.
 *
 * Design notes:
 * - The adapter consumes the SAME event stream the CLI and user callbacks consume; the data
 *   path never knows observability exists.
 * - Types below are structural subsets of `@opentelemetry/api` (>=1.9), so any real OTel
 *   `Meter`/`Tracer` satisfies them while Bastion keeps zero hard runtime dependency on the
 *   API package. `@opentelemetry/api` is an optional peer dependency for exactly this reason.
 * - Exported metric names follow OTel semantic-convention style under the `bastion.` prefix.
 *
 * Works with any OTLP-compatible backend: an OpenTelemetry Collector, Datadog (via the
 * collector's Datadog exporter or Datadog's OTLP intake), Grafana, Honeycomb, etc. See
 * `examples/observability/` for a ready-to-run collector setup.
 */
import type { Bastion } from './bastion';
import type { BastionEvent } from './events';

// ---- Structural subsets of @opentelemetry/api ---------------------------------------------

export type OtelAttributes = Record<string, string | number | boolean>;

export type OtelHistogramLike = { record(value: number, attributes?: OtelAttributes): void };
export type OtelCounterLike = { add(value: number, attributes?: OtelAttributes): void };
export type OtelObservableResultLike = {
  observe(value: number, attributes?: OtelAttributes): void;
};
export type OtelObservableGaugeLike = {
  addCallback(callback: (result: OtelObservableResultLike) => void): void;
  removeCallback(callback: (result: OtelObservableResultLike) => void): void;
};

export type OtelMeterLike = {
  createHistogram(
    name: string,
    options?: { description?: string; unit?: string },
  ): OtelHistogramLike;
  createCounter(name: string, options?: { description?: string; unit?: string }): OtelCounterLike;
  createObservableGauge(
    name: string,
    options?: { description?: string; unit?: string },
  ): OtelObservableGaugeLike;
};

export type OtelSpanLike = {
  addEvent(name: string, attributes?: OtelAttributes): unknown;
  setAttribute(key: string, value: string | number | boolean): unknown;
  setStatus(status: { code: number; message?: string }): unknown;
  end(): void;
};

export type OtelTracerLike = {
  startSpan(name: string, options?: { startTime?: number }): OtelSpanLike;
};

/** Mirrors @opentelemetry/api SpanStatusCode without importing it. */
const SPAN_STATUS_OK = 1;
const SPAN_STATUS_ERROR = 2;

export type InstrumentBastionOptions = Readonly<{
  meter?: OtelMeterLike;
  tracer?: OtelTracerLike;
}>;

export type BastionInstrumentation = Readonly<{
  /** Detach from the event stream and deregister gauge callbacks. */
  dispose(): void;
}>;

/**
 * Attaches OpenTelemetry instrumentation to a Bastion instance (or anything exposing its
 * `on`/`health` surface). Provide a `meter` for metrics, a `tracer` for transaction lifecycle
 * spans, or both.
 *
 * Metrics:
 * - `bastion.rpc.request.duration` (histogram, ms) - attrs: endpoint, method, outcome, hedged
 * - `bastion.rpc.request.count` (counter) - attrs: endpoint, method, outcome
 * - `bastion.rpc.retry.count` (counter) - attrs: method, reason
 * - `bastion.rpc.hedge.count` (counter) - attrs: method
 * - `bastion.endpoint.health.score` (observable gauge, 0..1) - attrs: endpoint, state
 * - `bastion.tx.count` (counter) - attrs: stage, route
 * - `bastion.tx.duration` (histogram, ms) - attrs: route (emitted on confirmation)
 * - `bastion.jito.count` (counter) - attrs: phase
 *
 * Traces: one `bastion.sendTransaction` span per logical send, with stage events
 * (built/simulated/signed/sent/rebroadcast), the signature and route as attributes, and
 * OK/ERROR status on confirmation/failure.
 *
 * @example
 * ```ts
 * import { metrics, trace } from '@opentelemetry/api';
 * const instrumentation = instrumentBastion(bastion, {
 *   meter: metrics.getMeter('bastion'),
 *   tracer: trace.getTracer('bastion'),
 * });
 * ```
 */
export function instrumentBastion(
  source: Pick<Bastion, 'on'> & Partial<Pick<Bastion, 'health'>>,
  options: InstrumentBastionOptions,
): BastionInstrumentation {
  const { meter, tracer } = options;

  let requestDuration: OtelHistogramLike | undefined;
  let requestCount: OtelCounterLike | undefined;
  let retryCount: OtelCounterLike | undefined;
  let hedgeCount: OtelCounterLike | undefined;
  let txCount: OtelCounterLike | undefined;
  let txDuration: OtelHistogramLike | undefined;
  let jitoCount: OtelCounterLike | undefined;
  let healthGauge: OtelObservableGaugeLike | undefined;
  let gaugeCallback: ((result: OtelObservableResultLike) => void) | undefined;

  if (meter) {
    requestDuration = meter.createHistogram('bastion.rpc.request.duration', {
      description: 'Latency of individual RPC request attempts',
      unit: 'ms',
    });
    requestCount = meter.createCounter('bastion.rpc.request.count', {
      description: 'RPC request attempts by outcome',
    });
    retryCount = meter.createCounter('bastion.rpc.retry.count', {
      description: 'Transport-level retries',
    });
    hedgeCount = meter.createCounter('bastion.rpc.hedge.count', {
      description: 'Hedged (duplicated) read requests',
    });
    txCount = meter.createCounter('bastion.tx.count', {
      description: 'Transaction lifecycle stage transitions',
    });
    txDuration = meter.createHistogram('bastion.tx.duration', {
      description: 'End-to-end duration from build to confirmation',
      unit: 'ms',
    });
    jitoCount = meter.createCounter('bastion.jito.count', {
      description: 'Jito block engine delivery outcomes',
    });
    const health = source.health?.bind(source);
    if (health) {
      healthGauge = meter.createObservableGauge('bastion.endpoint.health.score', {
        description: 'Composite endpoint health score (0..1)',
      });
      gaugeCallback = (result) => {
        for (const endpoint of health().endpoints) {
          result.observe(endpoint.score, { endpoint: endpoint.label, state: endpoint.state });
        }
      };
      healthGauge.addCallback(gaugeCallback);
    }
  }

  const txSpans = new Map<string, { span: OtelSpanLike; startedAt: number; route: string }>();

  const unsubscribe = source.on((event: BastionEvent) => {
    switch (event.type) {
      case 'request:success': {
        const attributes = {
          endpoint: event.endpoint,
          hedged: event.hedged,
          method: event.method,
          outcome: 'success',
        };
        requestDuration?.record(event.latencyMs, attributes);
        requestCount?.add(1, attributes);
        break;
      }
      case 'request:failure': {
        const attributes = {
          endpoint: event.endpoint,
          hedged: event.hedged,
          method: event.method,
          outcome: event.kind,
        };
        requestDuration?.record(event.latencyMs, attributes);
        requestCount?.add(1, attributes);
        break;
      }
      case 'request:retry':
        retryCount?.add(1, { method: event.method, reason: event.reason });
        break;
      case 'request:hedge':
        hedgeCount?.add(1, { method: event.method });
        break;
      case 'jito':
        jitoCount?.add(1, { phase: event.phase });
        break;
      case 'tx:stage': {
        const route = event.route ?? txSpans.get(event.txId)?.route ?? 'rpc';
        txCount?.add(1, { route, stage: event.stage });

        if (!tracer) break;
        let tracked = txSpans.get(event.txId);
        if (!tracked && event.stage === 'built') {
          tracked = {
            route,
            span: tracer.startSpan('bastion.sendTransaction'),
            startedAt: event.at,
          };
          txSpans.set(event.txId, tracked);
        }
        if (!tracked) break;
        if (event.route) tracked.route = event.route;
        tracked.span.addEvent(event.stage, {
          ...(event.detail ? { detail: event.detail } : {}),
          ...(event.endpoint ? { endpoint: event.endpoint } : {}),
        });
        if (event.signature) tracked.span.setAttribute('signature', event.signature);
        if (event.route) tracked.span.setAttribute('route', event.route);

        const isResignContinuation =
          event.stage === 'expired' && (event.detail?.startsWith('resigning') ?? false);
        if (event.stage === 'confirmed') {
          tracked.span.setStatus({ code: SPAN_STATUS_OK });
          if (event.slot !== undefined) tracked.span.setAttribute('slot', Number(event.slot));
          tracked.span.end();
          txDuration?.record(event.at - tracked.startedAt, { route: tracked.route });
          txSpans.delete(event.txId);
        } else if (
          (event.stage === 'failed' || event.stage === 'expired') &&
          !isResignContinuation
        ) {
          tracked.span.setStatus({ code: SPAN_STATUS_ERROR, message: event.detail ?? event.stage });
          tracked.span.end();
          txSpans.delete(event.txId);
        }
        break;
      }
      default:
        break;
    }
  });

  return {
    dispose() {
      unsubscribe();
      if (healthGauge && gaugeCallback) healthGauge.removeCallback(gaugeCallback);
      for (const { span } of txSpans.values()) span.end();
      txSpans.clear();
    },
  };
}
