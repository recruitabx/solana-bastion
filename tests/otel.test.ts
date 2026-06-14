/**
 * OpenTelemetry adapter tests with capturing fakes that match the structural subset of
 * `@opentelemetry/api` the adapter consumes (so any real Meter/Tracer works identically).
 */
import { generateKeyPairSigner } from '@solana/kit';
import { getAddMemoInstruction } from '@solana-program/memo';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createBastion } from '../src/bastion';
import {
  instrumentBastion,
  type OtelAttributes,
  type OtelMeterLike,
  type OtelObservableResultLike,
  type OtelSpanLike,
  type OtelTracerLike,
} from '../src/otel';
import { createMockCluster, type MockCluster } from '../src/testing';

function capturingMeter() {
  const records: Record<string, { value: number; attributes?: OtelAttributes }[]> = {};
  const adds: Record<string, { value: number; attributes?: OtelAttributes }[]> = {};
  const gauges: Record<string, ((result: OtelObservableResultLike) => void)[]> = {};
  const meter: OtelMeterLike = {
    createHistogram: (name) => ({
      record: (value, attributes) => {
        (records[name] ??= []).push(attributes ? { attributes, value } : { value });
      },
    }),
    createCounter: (name) => ({
      add: (value, attributes) => {
        (adds[name] ??= []).push(attributes ? { attributes, value } : { value });
      },
    }),
    createObservableGauge: (name) => ({
      addCallback: (callback) => {
        (gauges[name] ??= []).push(callback);
      },
      removeCallback: (callback) => {
        gauges[name] = (gauges[name] ?? []).filter((cb) => cb !== callback);
      },
    }),
  };
  return { adds, gauges, meter, records };
}

type SpanRecord = {
  name: string;
  events: { name: string; attributes?: OtelAttributes }[];
  attributes: Record<string, unknown>;
  status?: { code: number; message?: string };
  ended: boolean;
};

function capturingTracer() {
  const spans: SpanRecord[] = [];
  const tracer: OtelTracerLike = {
    startSpan(name) {
      const record: SpanRecord = { attributes: {}, ended: false, events: [], name };
      spans.push(record);
      const span: OtelSpanLike = {
        addEvent: (eventName, attributes) => {
          record.events.push(attributes ? { attributes, name: eventName } : { name: eventName });
        },
        setAttribute: (key, value) => {
          record.attributes[key] = value;
        },
        setStatus: (status) => {
          record.status = status;
        },
        end: () => {
          record.ended = true;
        },
      };
      return span;
    },
  };
  return { spans, tracer };
}

let cluster: MockCluster;
beforeEach(async () => {
  cluster = await createMockCluster({ endpointCount: 2, slotMs: 20 });
});
afterEach(async () => {
  await cluster.close();
});

function buildBastion(overrides: Parameters<typeof createBastion>[0]['retry'] = {}) {
  return createBastion({
    endpoints: cluster.urls.map((url, i) => ({ url, label: `rpc-${i}` })),
    strategy: 'primary-with-failover',
    hedging: { enabled: false },
    jito: false,
    subscriptions: false,
    retry: overrides,
  });
}

describe('instrumentBastion: metrics', () => {
  it('records request durations, counts, and the health gauge', async () => {
    const bastion = buildBastion();
    const { meter, records, adds, gauges } = capturingMeter();
    const instrumentation = instrumentBastion(bastion, { meter });

    await bastion.rpc.getSlot().send();
    await cluster.endpoints[0]!.kill();
    await bastion.rpc.getSlot().send(); // failure on rpc-0, success on rpc-1

    const durations = records['bastion.rpc.request.duration'] ?? [];
    expect(durations.length).toBeGreaterThanOrEqual(3);
    const outcomes = (adds['bastion.rpc.request.count'] ?? []).map(
      (entry) => entry.attributes?.['outcome'],
    );
    expect(outcomes).toContain('success');
    expect(outcomes.some((o) => o !== 'success')).toBe(true);
    expect((adds['bastion.rpc.retry.count'] ?? []).length).toBeGreaterThanOrEqual(1);

    // The observable gauge reports a score per endpoint when collected.
    const observed: { value: number; attributes?: OtelAttributes }[] = [];
    for (const callback of gauges['bastion.endpoint.health.score'] ?? []) {
      callback({
        observe: (value, attributes) =>
          observed.push(attributes ? { attributes, value } : { value }),
      });
    }
    expect(observed.length).toBe(2);
    expect(observed.every((o) => o.value >= 0 && o.value <= 1)).toBe(true);

    instrumentation.dispose();
    expect((gauges['bastion.endpoint.health.score'] ?? []).length).toBe(0);
  });

  it('counts hedges', async () => {
    const bastion = createBastion({
      endpoints: cluster.urls,
      strategy: 'primary-with-failover',
      hedging: { enabled: true, delayMs: 10 },
      jito: false,
      subscriptions: false,
    });
    cluster.endpoints[0]!.setFaults({ latency: { baseMs: 300 } });
    const { meter, adds } = capturingMeter();
    instrumentBastion(bastion, { meter });
    await bastion.rpc.getSlot().send();
    expect((adds['bastion.rpc.hedge.count'] ?? []).length).toBeGreaterThanOrEqual(1);
  });
});

describe('instrumentBastion: transaction spans', () => {
  it('builds one span per send with stage events and OK status', async () => {
    const bastion = buildBastion();
    const { tracer, spans } = capturingTracer();
    const { meter, records, adds } = capturingMeter();
    instrumentBastion(bastion, { meter, tracer });

    const signer = await generateKeyPairSigner();
    const result = await bastion.sendTransaction([getAddMemoInstruction({ memo: 'otel' })], {
      signer,
      pollIntervalMs: 25,
      rebroadcastIntervalMs: 60,
    });

    expect(spans.length).toBe(1);
    const span = spans[0]!;
    expect(span.name).toBe('bastion.sendTransaction');
    expect(span.ended).toBe(true);
    expect(span.status?.code).toBe(1); // OK
    expect(span.attributes['signature']).toBe(result.signature);
    const eventNames = span.events.map((event) => event.name);
    expect(eventNames).toEqual(
      expect.arrayContaining(['built', 'simulated', 'signed', 'sent', 'confirmed']),
    );
    expect((records['bastion.tx.duration'] ?? []).length).toBe(1);
    const stages = (adds['bastion.tx.count'] ?? []).map((entry) => entry.attributes?.['stage']);
    expect(stages).toContain('confirmed');
  });

  it('marks expired sends as errors', async () => {
    await cluster.close();
    cluster = await createMockCluster({
      endpointCount: 1,
      slotMs: 15,
      validBlockHeightOffset: 4,
      transactionPolicy: { neverLand: true },
    });
    const bastion = buildBastion();
    const { tracer, spans } = capturingTracer();
    instrumentBastion(bastion, { tracer });
    const signer = await generateKeyPairSigner();
    await expect(
      bastion.sendTransaction([getAddMemoInstruction({ memo: 'doomed' })], {
        signer,
        pollIntervalMs: 25,
      }),
    ).rejects.toThrow();
    expect(spans.length).toBe(1);
    expect(spans[0]!.ended).toBe(true);
    expect(spans[0]!.status?.code).toBe(2); // ERROR
  });
});
