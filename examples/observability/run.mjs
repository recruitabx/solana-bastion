/**
 * Drives Bastion under fault injection and exports metrics + traces over OTLP to the local
 * OpenTelemetry Collector (see docker-compose.yml). Fully keyless: it runs against Bastion's
 * own in-process mock cluster, so there is no mainnet, no wallet, and no API key anywhere.
 *
 *   docker compose up         # terminal 1: the collector
 *   npm install && npm start  # terminal 2: this script
 *
 * Watch the collector logs (or http://localhost:8889/metrics) to see bastion.* metrics and
 * bastion.sendTransaction spans appear in real time.
 */
import { metrics, trace } from '@opentelemetry/api';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { Resource } from '@opentelemetry/resources';
import { MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { BasicTracerProvider, BatchSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { ATTR_SERVICE_NAME } from '@opentelemetry/semantic-conventions';

import { createBastion } from 'solana-bastion';
import { instrumentBastion } from 'solana-bastion/otel';
import { createMockCluster } from 'solana-bastion/testing';
import { generateKeyPairSigner } from '@solana/kit';
import { getAddMemoInstruction } from '@solana-program/memo';

const COLLECTOR = process.env.OTLP_ENDPOINT ?? 'http://localhost:4318';
const resource = new Resource({ [ATTR_SERVICE_NAME]: 'bastion-observability-demo' });

const meterProvider = new MeterProvider({
  resource,
  readers: [
    new PeriodicExportingMetricReader({
      exporter: new OTLPMetricExporter({ url: `${COLLECTOR}/v1/metrics` }),
      exportIntervalMillis: 2000,
    }),
  ],
});
metrics.setGlobalMeterProvider(meterProvider);

const tracerProvider = new BasicTracerProvider({ resource });
tracerProvider.addSpanProcessor(
  new BatchSpanProcessor(new OTLPTraceExporter({ url: `${COLLECTOR}/v1/traces` })),
);
trace.setGlobalTracerProvider(tracerProvider);

const cluster = await createMockCluster({
  endpointCount: 3,
  slotMs: 50,
  faults: [
    { dropRate: 0.25, latency: { baseMs: 200, jitterMs: 150 } },
    { rateLimit: { every: 10, retryAfterMs: 1000 } },
    {},
  ],
});

const bastion = createBastion({
  endpoints: cluster.urls.map((url, i) => ({ url, label: `rpc-${i}` })),
  jito: false,
  subscriptions: false,
});

const instrumentation = instrumentBastion(bastion, {
  meter: metrics.getMeter('bastion'),
  tracer: trace.getTracer('bastion'),
});

const signer = await generateKeyPairSigner();
let running = true;
process.on('SIGINT', () => {
  running = false;
});

console.log('Streaming bastion.* metrics + traces to', COLLECTOR);
console.log('Watch `docker compose logs -f otel-collector` or http://localhost:8889/metrics');
console.log('Ctrl+C to stop.\n');

let tick = 0;
while (running) {
  tick += 1;
  await Promise.allSettled([
    bastion.rpc.getSlot().send(),
    bastion.rpc.getLatestBlockhash().send(),
    tick % 4 === 0
      ? bastion.sendTransaction([getAddMemoInstruction({ memo: `otel demo #${tick}` })], {
          signer,
          pollIntervalMs: 250,
          rebroadcastIntervalMs: 1000,
        })
      : Promise.resolve(),
  ]);
  if (tick % 5 === 0) console.log(`tick ${tick}: health =`, JSON.stringify(bastion.health().endpoints.map((e) => ({ label: e.label, state: e.state, score: Number(e.score.toFixed(2)) }))));
  await new Promise((r) => setTimeout(r, 500));
}

console.log('\nShutting down...');
instrumentation.dispose();
await meterProvider.forceFlush();
await tracerProvider.forceFlush();
await cluster.close();
await meterProvider.shutdown();
await tracerProvider.shutdown();
process.exit(0);
