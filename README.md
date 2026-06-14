# Bastion

**Systems-grade RPC and transaction resilience for Solana.** Built on `@solana/web3.js` v2 -
now [`@solana/kit`](https://github.com/anza-xyz/kit).

![tests](https://img.shields.io/badge/tests-213%20passing-3fb950)
![coverage](https://img.shields.io/badge/coverage-%E2%89%A590%25-3fb950)
![kit](https://img.shields.io/badge/%40solana%2Fkit-6.9-58a6ff)
![license](https://img.shields.io/badge/license-MIT-blue)

Bastion is a drop-in resilience layer for Solana dApps. It turns a list of RPC endpoints into a
health-scored pool with circuit breakers, hedged reads, and automatic failover, and wraps
transaction sending in a managed pipeline that estimates compute, prices priority fees
dynamically, routes through Jito for MEV protection, rebroadcasts until landing, and confirms -
all behind an API that *is* a kit RPC client, so your existing kit code keeps working and just
stops failing.

```ts
import { createBastion } from 'solana-bastion';

const bastion = createBastion({
  endpoints: [
    { url: 'https://mainnet.helius-rpc.com/?api-key=...', weight: 3 },
    'https://api.mainnet-beta.solana.com',
  ],
});

const slot = await bastion.rpc.getSlot().send(); // resilient: hedged, failed-over, breakered
const result = await bastion.sendTransaction(instructions, {
  signer, // any kit TransactionSigner (keypair, wallet bridge, ...)
  route: 'jito-with-rpc-fallback', // MEV-protected, falls back to RPC if Jito is down
});
console.log(result.signature, result.slot, result.deliveredVia);
```

That is the whole adoption cost. `bastion.rpc` is a full `Rpc<SolanaRpcApi>`; pass it anywhere a
kit RPC is accepted.

## See it work: `npm run demo:chaos`

The demo spins up an in-process mock Solana cluster, injects a hostile fault profile (30% packet
drops + latency on the primary, periodic rate-limiting on the second endpoint, and a third
endpoint that dies mid-run and recovers), then runs the **identical workload** through a naive
single-endpoint kit client and through Bastion, side by side. Every number is measured live.

```bash
git clone <repo> && cd bastion
npm install
npm run demo:chaos        # ~20s, no API keys, no mainnet, no wallet
```

Representative run (`--seed 42 --duration 15`, fully reproducible):

| client  | reads OK | read success | tx confirmed | tx success |
| ------- | -------- | ------------ | ------------ | ---------- |
| naive   | 47 / 72  | 65.3%        | 1 / 9        | **11.1%**  |
| bastion | 72 / 72  | **100.0%**   | 9 / 9        | **100.0%** |

> Same network. Same workload. Bastion did it with 43 failovers/retries, 13 hedged reads, 3
> circuit-breaker trips, and 4 rate-limit cooldowns - none of which the caller ever saw.

The fault injection is the only thing simulated; the comparison is real, and the harness that
powers it ships as a public export (`solana-bastion/testing`) so you can point it at your own
dApp. `bastion chaos` refuses any non-localhost target by construction.

Run it across many seeds yourself with `npm run bench` - the committed [BENCHMARK.md](BENCHMARK.md)
shows naive **60%** vs Bastion **100%** mean transaction landing across 5 seeds.

## Durable nonce: transactions that never expire

Blockhash transactions die in ~60-90 seconds - during congestion, often before they land. Bastion
supports **durable nonces**, which remove the clock entirely: the transaction stays valid until
the on-chain nonce advances (which, for your own fee payer, happens exactly when it lands), so
Bastion rebroadcasts the identical bytes until it does, and **exactly one copy can ever land**.

```ts
const result = await bastion.sendTransaction(instructions, {
  signer,
  durableNonce: { nonceAccountAddress }, // create the nonce account once, reuse forever
});
// result.lifetime === 'durable-nonce' — no expiry, no re-sign, no double-send window
```

This is the gold standard for must-land transactions (treasury ops, liquidations). The test suite
proves it: under conditions where a blockhash transaction provably expires, the durable-nonce
transaction keeps going and lands exactly once - demonstrated deterministically, not staged. See
[DESIGN.md](DESIGN.md#durable-nonce-removing-the-clock).

## Bounty requirements → where they live

| Requirement | Implementation | Tests |
| --- | --- | --- |
| **Web3.js v2.0 compatibility, verified with tests** | Bastion's transport is a kit `RpcTransport`; `bastion.rpc` is `Rpc<SolanaRpcApi>`. Ships as a kit v6 plugin too. [`src/transport.ts`](src/transport.ts), [`src/kit-plugin.ts`](src/kit-plugin.ts) | [`tests/kit-compat.test.ts`](tests/kit-compat.test.ts) - type-level + runtime, unmodified kit pipeline gaining failover |
| **Wallet adapter integration (≥1 major wallet)** | Wallet-standard bridge (Phantom/Solflare/Backpack) + legacy `@solana/wallet-adapter` bridge. [`src/wallets.ts`](src/wallets.ts) | [`tests/wallets.test.ts`](tests/wallets.test.ts) + [`examples/wallet-demo`](examples/wallet-demo) (devnet, Phantom) |
| **Route via MEV relays with automatic RPC fallback** | Jito block engine routing, tip handling, `dontFront`, revert protection, `deliver` vs `mev-strict` policies. [`src/jito.ts`](src/jito.ts), [`src/conductor.ts`](src/conductor.ts) | [`tests/jito.test.ts`](tests/jito.test.ts), [`tests/conductor.e2e.test.ts`](tests/conductor.e2e.test.ts) |
| **Fetch external fee estimates dynamically** | Helius `getPriorityFeeEstimate` oracle + native `getRecentPrioritizationFees` fallback + static floor, composed with clamps and budget caps. [`src/fees.ts`](src/fees.ts) | [`tests/fees.test.ts`](tests/fees.test.ts) |
| **Distribute traffic across healthy nodes (anti rate-limit)** | Health-scored pool, 4 selection strategies, slot-lag detection, 429-aware cooldowns. [`src/pool.ts`](src/pool.ts), [`src/health.ts`](src/health.ts), [`src/breaker.ts`](src/breaker.ts) | [`tests/pool.test.ts`](tests/pool.test.ts), [`tests/transport.integration.test.ts`](tests/transport.integration.test.ts) |
| **Export RPC metrics to OpenTelemetry / Datadog** | Zero-dep event stream → OTel adapter (metrics + traces). [`src/otel.ts`](src/otel.ts), [`examples/observability`](examples/observability) | [`tests/otel.test.ts`](tests/otel.test.ts) |
| **Real-time monitoring tool** | `bastion monitor` live dashboard + `bastion doctor` one-shot report. [`src/cli/monitor.ts`](src/cli/monitor.ts), [`src/cli/doctor.ts`](src/cli/doctor.ts) | [`tests/cli-commands.test.ts`](tests/cli-commands.test.ts) |
| **Diagnostics CLI functional** | `bastion doctor` / `monitor` / `chaos`. [`src/cli`](src/cli) | [`tests/cli-units.test.ts`](tests/cli-units.test.ts), [`tests/cli-commands.test.ts`](tests/cli-commands.test.ts) |
| **90%+ coverage with network simulation tests** | Mock cluster + chaos harness; thresholds enforced in [`vitest.config.ts`](vitest.config.ts). | 203 tests; scenario suites across [`tests/`](tests) |

## Architecture

```mermaid
flowchart TB
  subgraph App["your dApp"]
    direction LR
    K["kit code<br/>bastion.rpc"]
    S["bastion.sendTransaction(ix, opts)"]
  end

  K --> T
  S --> C

  subgraph Core["Bastion core"]
    T["resilient transport<br/>retry · hedge · failover"]
    subgraph Pool["endpoint pool"]
      H["health score<br/>EWMA · errors · slot-lag"]
      B["circuit breakers<br/>+ 429 cooldowns"]
    end
    C["transaction conductor<br/>simulate → fee → sign → route → confirm"]
    F["fee oracles<br/>helius → native → static"]
    J["Jito router<br/>tip · dontFront · fallback"]
    CF["confirmation engine<br/>poll + WS · rebroadcast"]
  end

  T --> Pool
  C --> F
  C --> J
  C --> CF
  CF --> T
  J -. "fallback" .-> T

  Core --> EB["event stream"]
  EB --> O["OTel adapter"]
  EB --> CLI["doctor · monitor · chaos"]
  EB --> CB["your onEvent"]
```

## Resilience semantics (the parts that matter)

**Reads retry, hedge, and fail over. Sends fail over but never hedge.** Every transport-level
retry resends the *same bytes*. For `sendTransaction` that is the same signed transaction with
the same signature, which cannot land twice - so failing a send over to another endpoint is safe
by construction. What is never automatic is *re-signing* (a different transaction); that lives
behind the conductor's explicit `resignOnExpiry`. Hedging (firing concurrent duplicates) stays
reads-only. See [`src/methods.ts`](src/methods.ts).

**Hedged reads.** If the best endpoint hasn't answered within an adaptive delay (≈ its p95
latency), Bastion fires a duplicate at the next-best endpoint and takes the first success,
aborting the loser - whose abort is *not* counted against its health. Tail latency drops without
multiplying load on every request.

**Slot-lag detection.** An endpoint can answer in 20ms and still be 80 slots behind the cluster,
silently serving stale reads. Bastion tracks the pool's max observed slot (passively, from
`context.slot` in responses) and demotes laggards - the "up but stale" failure mode naive health
checks miss. See [`src/health.ts`](src/health.ts).

**Circuit breakers vs rate limits.** Consecutive failures open a breaker (closed → open →
half-open → closed) with full-jitter cooldowns. A `429` is treated differently: the endpoint is
healthy and asking us to back off, so it is *suspended* (honoring `Retry-After`) without counting
as a failure or tripping the breaker. See [`src/breaker.ts`](src/breaker.ts).

**Blockhash-lifetime-aware rebroadcast.** The conductor rebroadcasts the same signed bytes every
~2s while the blockhash is provably still valid. Once block height passes `lastValidBlockHeight`,
it does one final grace-check (statuses lag height by a beat) and then throws a typed
`TransactionExpiredError`. With `resignOnExpiry: true` it rebuilds with a fresh blockhash and
re-signs - and because that only happens *after* the previous transaction is proven un-landable,
exactly one transaction lands. Or skip the clock entirely with `durableNonce` (above). See
[`src/confirm.ts`](src/confirm.ts), [`src/conductor.ts`](src/conductor.ts), [`src/nonce.ts`](src/nonce.ts).

For the full reasoning behind every mechanism - the failure taxonomy, the 429-vs-failure
distinction, slot-lag detection, and the durable-nonce exactly-once argument - see
**[DESIGN.md](DESIGN.md)**.

**Jito fallback trade-off, made explicit.** With `route: 'jito-with-rpc-fallback'`, a block-engine
timeout/429/5xx falls back to broadcasting the same signed tx over the RPC pool: delivery is
restored but MEV protection is forfeited for that attempt (a `jito:fallback` event fires). If you
would rather *not land* than be exposed, `fallbackPolicy` is effectively `mev-strict` via
`route: 'jito'`, which fails closed with `MevProtectionUnavailableError` and never leaks the tx
to public RPC. Strict-Jito rebroadcasts also travel through the block engine only - never RPC.
See [`src/conductor.ts`](src/conductor.ts) and the Jito tests.

## Fee oracles

```ts
import { createBastion, heliusFeeOracle } from 'solana-bastion';

createBastion({
  endpoints: [...],
  fees: {
    oracle: heliusFeeOracle('https://mainnet.helius-rpc.com/?api-key=...'),
    maxMicroLamports: 1_000_000n, // clamp the per-CU price
  },
});
```

Bastion always appends the native `getRecentPrioritizationFees` oracle and a static floor behind
your primary, so fee estimation degrades gracefully instead of failing a send: Helius down →
on-chain percentile → static. Results are clamped (`min`/`max` per CU) and capped by an absolute
`maxPriorityFeeLamports` budget, so a misbehaving fee source can never make you overpay. Oracles
are plain functions - bring your own with `composeFeeOracles`.

## Wallets

```ts
import { signerFromWalletStandardAccount } from 'solana-bastion/wallets'; // Phantom, Solflare...
import { signerFromWalletAdapter } from 'solana-bastion/wallets';         // legacy adapters
```

Both return a kit `TransactionSigner` that drops straight into `bastion.sendTransaction`. The
wallet-standard official bridges are re-exported too. Runnable devnet demo with Phantom:
[`examples/wallet-demo`](examples/wallet-demo).

## Kit v6 plugin

```ts
import { createClient } from '@solana/kit';
import { bastionRpc } from 'solana-bastion/kit-plugin';

const client = createClient().use(bastionRpc({ endpoints: [...] }));
await client.rpc.getLatestBlockhash().send();
client.bastion.health(); // resilience introspection on the same client
```

Installs `rpc`, `rpcSubscriptions`, and `bastion` on a kit client; composes with official plugins
(`@solana/kit-plugin-payer`, planners, executors).

## Observability

`instrumentBastion(bastion, { meter, tracer })` translates the event stream into OpenTelemetry
metrics (`bastion.rpc.request.duration`, `bastion.endpoint.health.score`, `bastion.tx.duration`,
...) and per-transaction spans. The core has zero OTel dependency - `@opentelemetry/api` is an
optional peer. Keyless collector walkthrough (with the Datadog path documented):
[`examples/observability`](examples/observability).

## CLI

```bash
npx bastion doctor   --endpoints https://a,https://b   # one-shot health report, CI exit codes
npx bastion monitor  --watch <signature>               # live dashboard + tx watcher
npx bastion chaos    --duration 30 --seed 1             # the naive-vs-bastion demo
```

## Test your own dApp against network failure

The chaos harness is a feature, not just our test rig:

```ts
import { createMockCluster, chaosTransport } from 'solana-bastion/testing';

const cluster = await createMockCluster({
  endpointCount: 3,
  faults: [{ dropRate: 0.3, latency: { baseMs: 300, jitterMs: 200 } }, {}, {}],
});
// point your client at cluster.urls, assert it survives. Deterministic under a seed.
await cluster.close();
```

`createMockCluster` runs real HTTP/WS servers with scriptable per-endpoint faults (drops, hangs,
latency, 429 bursts, malformed bodies, slot lag, method-scoped RPC errors), a mock Jito block
engine, and a controllable ledger. `chaosTransport` wraps any kit transport with the same faults
for socket-free unit tests.

## Limitations (honest)

- **Subscriptions are polling-first.** WebSocket notifications *accelerate* confirmation but are
  never load-bearing; during a reconnect window a notification can be missed, and the polling
  reconciliation covers it. Bastion does not multiplex or de-duplicate subscriptions across
  endpoints.
- **The mock cluster is HTTP-only.** It faithfully models the RPC methods Bastion touches and the
  failure modes that matter for resilience, but it is not a validator - no real execution, no SVM.
- **Jito tip floor / regions** are fetched best-effort; if the tip-floor API is unreachable,
  Bastion uses the 1000-lamport minimum rather than failing the send.
- **`sendBundle`** (multi-tx atomic bundles) is not exposed yet; single-transaction MEV-protected
  sends and revert protection are.

## License

MIT. See [LICENSE](LICENSE). No code copied from existing SDKs; built against public docs for
`@solana/kit`, Jito, and Helius.
