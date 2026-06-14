# Design: resilience engineering for Solana RPC

This document explains *why* Bastion is built the way it is. The headline features (failover,
hedging, Jito routing) are table stakes; the value is in the edge cases, and the reasoning
behind each one. If you are evaluating this SDK, this is the part that separates a retry loop
from a systems-grade resilience layer.

## The problem, grounded in real incidents

Solana's failure modes are not hypothetical. During the **February and April 2024** congestion
episodes, the priority-fee market broke down and a large fraction of transactions failed to land
for hours - not because they were invalid, but because clients could not get them included before
their blockhash expired. dApps that hard-coded a single RPC, a fixed priority fee, and a
fire-and-forget `sendTransaction` simply failed. The lessons that shaped Bastion:

1. **An RPC endpoint that is "up" can still be useless** - rate-limited, or many slots behind the
   cluster while still answering `getSlot` instantly.
2. **A transaction that simulated fine can still never land** - if the fee is too low for current
   congestion, or the blockhash expires while you wait.
3. **Re-sending naively is dangerous** - the line between safe rebroadcast and accidental
   double-execution is exactly where most home-grown retry code gets it wrong.

Bastion is organized around these three realities: the **pool** (where to send), the **fee
oracle** (how much to bid), and the **conductor** (how to send and confirm safely).

## A failure taxonomy

Every failure is classified, because the right response differs completely by kind. This lives in
[`src/events.ts`](src/events.ts) (`FailureKind`) and [`src/methods.ts`](src/methods.ts).

| Failure | What it means | Bastion's response |
| --- | --- | --- |
| `network` | DNS / refused / reset / fetch failure | fail over to another endpoint; count against health |
| `timeout` | per-attempt deadline elapsed | fail over; the endpoint is slow, down-score it |
| `http` (5xx) | endpoint-side error | fail over; count against health |
| `rate-limit` (429) | endpoint is healthy, telling us to slow down | **suspend** the endpoint (honor `Retry-After`), do **not** count as failure |
| `rpc-error` (node behind) | JSON-RPC error signalling a sick node (e.g. -32005) | treat as endpoint failure, retry elsewhere |
| `malformed` | 2xx but unparseable body | fail over; count against health |
| `aborted` | the caller cancelled, or a hedge lost the race | **not** an endpoint failure; release resources, don't down-score |

The 429-vs-failure distinction matters more than it looks: treating rate limits as failures
trips circuit breakers against your *best* endpoints during exactly the congestion where you need
them, creating a self-inflicted outage. Bastion suspends instead, and routes elsewhere until the
cooldown expires.

## Reads vs sends: the idempotency line

This is the single most important correctness decision in the SDK.

- **Reads** (`getSlot`, `getAccountInfo`, ...) are idempotent. Bastion retries them across
  endpoints and **hedges** them: if the best endpoint is slow, a duplicate fires at the next-best
  and the first answer wins. Tail latency drops without multiplying load on every request.
- **Sends** are not idempotent in general - but a *rebroadcast of the same signed bytes* is,
  because a transaction signature can only land once. So Bastion **fails sends over** across
  endpoints (same bytes, same signature, safe) but **never hedges** them (concurrent duplicates
  waste rate limit) and **never silently re-signs** them.
- **Re-signing** creates a *different* transaction. Doing it while the original might still land
  risks double-execution. Bastion only re-signs after the original is **provably** dead (its
  blockhash expired past `lastValidBlockHeight`), and only when you opt in with `resignOnExpiry`.

The classification is enforced in code: `isRetryableMethod` / `isHedgeableMethod` gate the
transport, and the conductor owns the re-sign decision. A test (`tests/transport.test.ts`)
asserts the bytes are identical across send failovers.

## Health scoring: catching the "up but stale" node

A naive health check pings `getHealth` and moves on. But an endpoint can return `ok` and still be
50 slots behind the cluster, serving stale account data that makes your dApp compute on the past.

Bastion's health score ([`src/health.ts`](src/health.ts)) combines three signals:

```
score = 0.5 * successRate + 0.3 * latencyScore + 0.2 * slotFreshness
```

`slotFreshness` is the differentiator. Bastion tracks the maximum slot observed across the whole
pool (passively, from the `context.slot` that rides along in most RPC responses - no extra
requests) and penalizes endpoints that fall behind it. Severely lagged endpoints are demoted to
failover-only, so reads stop routing to them entirely. This is the failure mode naive health
checks miss.

## Circuit breakers with jittered recovery

Per-endpoint breakers ([`src/breaker.ts`](src/breaker.ts)): `closed -> open` after K consecutive
failures, `open -> half-open` after a cooldown, `half-open -> closed` on a probe success. Two
deliberate details:

- **Full-jitter cooldowns that grow per trip.** When many clients lose the same endpoint at once,
  synchronized retries create a thundering herd that knocks it back over the moment it recovers.
  Full jitter (`delay = random() * min(cap, base * 2^trips)`) spreads the retry storm across the
  widest possible window.
- **429 suspensions bypass the breaker entirely.** As above - a rate-limited endpoint is healthy,
  so it is paused, not tripped.

## The send pipeline, stage by stage

The conductor ([`src/conductor.ts`](src/conductor.ts)) runs:

```
build → simulate (CU estimate) → price (fee oracle) → set lifetime → sign → route → confirm
```

- **Simulate for compute units.** Set the CU limit to the simulated consumption × 1.15. Too low
  and the transaction fails; too high and you overpay and crowd the block. The margin absorbs
  run-to-run variance.
- **Price dynamically, then clamp.** The fee oracle (Helius → native percentile → static floor,
  [`src/fees.ts`](src/fees.ts)) sets the priority fee from live network conditions. But an
  external API can misfire, so the result is clamped (`min`/`max` per CU) and bounded by an
  absolute `maxPriorityFeeLamports` budget. **A bad fee oracle can never make you overpay** - the
  guardrail is structural, not advisory.
- **Confirm with polling as the source of truth.** WebSocket notifications *accelerate*
  confirmation but are never load-bearing: a reconnect window can drop a notification, so polling
  reconciliation always runs underneath ([`src/confirm.ts`](src/confirm.ts)). This is a
  deliberate inversion of the common "subscribe and hope" pattern.
- **Rebroadcast within the lifetime.** The same signed bytes go out every ~2s while the blockhash
  is still valid. On expiry, one grace-check (statuses lag block height by a beat), then a typed
  `TransactionExpiredError`.

## Durable nonce: removing the clock

Blockhash lifetimes are the root cause of congestion-era transaction loss: ~60-90 seconds and the
transaction is dead. **A durable nonce removes the clock** ([`src/nonce.ts`](src/nonce.ts)).

The transaction stays valid until the on-chain nonce advances, which - for a nonce only your fee
payer can authorize - happens precisely when *your* transaction lands. So Bastion can rebroadcast
the identical signed bytes for minutes or hours, and **exactly one copy can ever land**, enforced
by the protocol rather than by timing luck. There is no re-sign, so there is no double-execution
window at all.

This is demonstrated deterministically in [`tests/nonce.test.ts`](tests/nonce.test.ts): under a
fault profile where a blockhash transaction provably expires (`TransactionExpiredError`), the
durable-nonce transaction keeps going and lands exactly once. The mock cluster models the real
distinction - it parses the wire to detect the advance-nonce instruction and gives nonce
transactions no height expiry - so the test is honest, not staged.

When to use it: high-value or must-land transactions (treasury operations, liquidations, anything
where "try again in a minute" is not acceptable). The cost is one nonce account (rent ~0.0015 SOL,
created once) and that the nonce serializes transactions through that account.

## MEV routing and the fallback trade-off

Jito routing ([`src/jito.ts`](src/jito.ts)) gives MEV protection by sending through the block
engine with a tip. The interesting design question is what to do when the block engine is *down*,
and Bastion makes the trade-off explicit rather than guessing:

- `route: 'jito-with-rpc-fallback'` (recommended for swaps): on a block-engine
  timeout/429/5xx, broadcast the same signed transaction over the RPC pool. **Delivery is
  restored, but MEV protection is forfeited for that attempt** - a `jito:fallback` event fires so
  you can see it.
- `route: 'jito'` (fail-closed / mev-strict): if the block engine is unavailable, throw
  `MevProtectionUnavailableError` and never leak the transaction to public RPC. For users who
  would rather not land than be frontrun. Strict-Jito rebroadcasts also travel through the block
  engine only.

There is no universally correct answer here, which is exactly why it is a caller decision and not
a hidden default.

## What Bastion deliberately does not do

- **It does not multiplex subscriptions** across endpoints. WebSockets are an optimization, not a
  guarantee; polling is the backstop.
- **It does not spam every endpoint with every send.** Some landing-rate maximizers broadcast a
  transaction to many endpoints plus Jito simultaneously. Bastion treats that as the caller's
  choice (you can, by sending through multiple configured paths), not a default, because it
  multiplies rate-limit pressure and tip cost.
- **It does not hide its failures.** Every failover, hedge, breaker trip, and Jito fallback is an
  event on the stream - visible in telemetry and the CLI - because resilience you cannot observe
  is resilience you cannot trust.

## Where to look in the code

| Concern | File |
| --- | --- |
| Endpoint selection, health, breakers | [`src/pool.ts`](src/pool.ts), [`src/health.ts`](src/health.ts), [`src/breaker.ts`](src/breaker.ts) |
| Resilient transport (retry/hedge/failover) | [`src/transport.ts`](src/transport.ts) |
| Send pipeline | [`src/conductor.ts`](src/conductor.ts) |
| Confirmation + rebroadcast | [`src/confirm.ts`](src/confirm.ts) |
| Durable nonce | [`src/nonce.ts`](src/nonce.ts) |
| Fee oracles | [`src/fees.ts`](src/fees.ts) |
| Jito routing | [`src/jito.ts`](src/jito.ts) |
| Chaos harness (the proof) | [`src/testing/`](src/testing) |
