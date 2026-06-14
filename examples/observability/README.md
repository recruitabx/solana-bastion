# Bastion observability demo (OpenTelemetry + Datadog)

Watch Bastion's RPC metrics and transaction traces flow into an OpenTelemetry Collector in
real time. **No API keys, no mainnet, no wallet** - it runs against Bastion's in-process mock
cluster with injected faults so you can see retries, hedges, and failovers show up as telemetry.

## Keyless path (60 seconds)

```bash
# from this folder
docker compose up -d                 # start the OTel Collector (keyless: debug + Prometheus)
cd ../.. && npm run build && cd -     # build solana-bastion (the example links to it)
npm install                          # install the OTel SDK for this example
npm start                            # drive Bastion traffic, push OTLP to the collector
```

Now watch the telemetry:

```bash
docker compose logs -f otel-collector     # metrics + spans printed live (debug exporter)
# or scrape the Prometheus view:
curl -s http://localhost:8889/metrics | grep bastion_
```

You will see, within a couple of seconds:

- `bastion_rpc_request_duration_*` histograms tagged by `endpoint`, `method`, `outcome`
- `bastion_rpc_request_count_total`, `bastion_rpc_retry_count_total`, `bastion_rpc_hedge_count_total`
- `bastion_endpoint_health_score` gauge per endpoint (drops when fault injection bites)
- `bastion_tx_count_total` and `bastion_tx_duration_*`
- `bastion.sendTransaction` spans with `built -> simulated -> signed -> sent -> confirmed` events

Ctrl+C the `npm start` process to flush and exit cleanly.

## What's wired

`run.mjs` is the whole integration, and it is tiny:

```js
import { metrics, trace } from '@opentelemetry/api';
import { instrumentBastion } from 'solana-bastion/otel';

const instrumentation = instrumentBastion(bastion, {
  meter: metrics.getMeter('bastion'),
  tracer: trace.getTracer('bastion'),
});
```

That's it. `instrumentBastion` subscribes to Bastion's event stream and translates it into OTel
metrics and spans. Bastion's core has **zero** OpenTelemetry dependency - `@opentelemetry/api`
is an optional peer, and the adapter accepts any object matching the API's shape.

## Datadog path

Two supported routes, both via the collector you already have running:

1. **OTel Collector -> Datadog exporter.** Uncomment the `datadog` exporter block in
   [`otel-collector-config.yaml`](./otel-collector-config.yaml), set `DD_API_KEY` in your
   environment (and uncomment it in `docker-compose.yml`), and restart the collector. Bastion
   metrics and traces land in Datadog APM/Metrics with no code change.

2. **Datadog Agent OTLP intake.** Point `OTLP_ENDPOINT` at a Datadog Agent that has OTLP
   ingestion enabled (`http://<agent>:4318`) instead of the bundled collector.

The Datadog path is the only part of this example that needs a key; everything above is free
and offline.
