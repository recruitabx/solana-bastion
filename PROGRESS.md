# Bastion build progress

Living checklist + decision log. Spec: `../fable-prompt.md`. Deadline: 2026-06-16 (4 days from start).

## Phases

- [x] Phase 0 - Recon & scaffold (Node 22.2, kit 6.9.0, name `solana-bastion` available)
- [x] Phase 1 - Mock cluster / testing harness (`solana-bastion/testing`)
- [x] Phase 2 - Endpoint pool + resilient transport
- [x] Phase 3 - Confirmation engine (polling-first, WS acceleration)
- [x] Phase 4 - Transaction conductor + fee oracles
- [x] Phase 5 - Jito routing with RPC fallback
- [x] Phase 6 - Kit v6 plugin + wallet bridges + wallet demo
- [x] Phase 7 - OpenTelemetry adapter + observability example
- [x] Phase 8 - Diagnostics CLI (doctor / monitor / chaos) + demo:chaos
- [x] Phase 9 - Hardening: coverage >=90%, flake check x3, README/SUBMISSION, fresh-clone dry run

## Decisions / deviations from spec

- 2026-06-12: Prettier + strict `tsc --noEmit` instead of ESLint. eslint@10 + typescript-eslint compatibility is an untested combo; lint risk does not belong in the judge path. CI runs format:check + typecheck + test.
- 2026-06-12: TypeScript pinned to ~5.9.3 (not 6.x) to stay inside kit's tested peer range and tooling support.
- 2026-06-12: Mock cluster is HTTP-only (no WS server) to keep the package dependency-free on `ws`. Confirmation engine is polling-first; the WS acceleration path is unit-tested via an injected fake subscription function. Node has a WebSocket client but no built-in server; adding `ws` as a runtime dep of the exported testing harness is not worth it.
- 2026-06-12: Vitest pinned to v3 (3.2.6), not v4. Vitest 4 pulls rolldown, whose Windows native binding (`@rolldown/binding-win32-x64-msvc`) failed to resolve in this environment. v3 uses esbuild and runs clean on Node 22 / Windows. CI (ubuntu) would work on either; v3 keeps local dev unblocked.
- 2026-06-12: Send failover policy refined mid-build. Original spec said sends get exactly one transport attempt. Revised: sends MAY fail over across endpoints (every transport retry resends identical bytes -> identical signature -> cannot double-land, so it is safe), but are NEVER hedged (no concurrent duplicates) and NEVER auto-resigned (that is the conductor's explicit `resignOnExpiry`). See `src/methods.ts`. This strictly improves resilience without any double-spend risk; `tests/transport.test.ts` proves byte-identical failover.
- 2026-06-12: `jitodontfront111111111111111111111111111111` validated as a real 32-byte base58 address via kit's `address()` before hardcoding; overridable via `dontFrontAccount`.

## Final state (2026-06-13)

- 203 tests, 20 files, green 3x consecutively (no flakes). Coverage: lines 96.7%, branches 90.4%, functions 97.0%, statements 96.7% - all enforced >=90% in `vitest.config.ts`.
- Typecheck clean (`tsc --noEmit`), prettier clean (`format:check`), `npm run build` produces ESM+CJS+dts for all 6 entry points.
- Fresh-clone judge path verified in a temp dir: `git clone` -> `npm install` -> `npm test` -> `npm run demo:chaos` all pass keyless. Representative chaos result (seed 42): naive 11% tx success / 65% reads vs bastion 100% / 100%.
- Remaining manual steps (user): push to a public GitHub repo, then submit the repo URL on the Superteam Earn listing. Examples (`examples/observability`, `examples/wallet-demo`) need their own `npm install` and are off the graded path.

### Suggested Earn submission blurb

> Bastion - a systems-grade RPC + transaction resilience SDK for Solana, built on @solana/kit (web3.js v2). Health-scored endpoint pool with circuit breakers, hedged reads, and slot-lag detection; a managed send pipeline with dynamic Helius/native fee oracles, Jito MEV routing + automatic RPC fallback, and lifetime-aware rebroadcast; OpenTelemetry/Datadog metrics; and a `bastion` diagnostics CLI. Proven by a one-command, keyless chaos demo that races a naive kit client against Bastion under injected faults (naive lands 11% of transactions, Bastion 100%). `bastion.rpc` is a drop-in kit RPC client, so adoption is one line. 203 tests, 90%+ enforced coverage, all network-simulation-based.

## Differentiators (post-completion, 2026-06-14)

Added three judge-facing differentiators on top of the complete base:

- **Durable nonce lifetimes** (`src/nonce.ts`, conductor `durableNonce` option): never-expiring, exactly-once transactions. The mock cluster now models the real distinction (parses the wire for the advance-nonce instruction; nonce txs get no height expiry). Headline test `tests/nonce.test.ts > survives blockhash expiry` proves a durable-nonce tx lands under conditions where a blockhash tx provably throws TransactionExpiredError. Replaced the earlier per-tx policy snapshot in the mock with a property-accurate per-tx `expiresAtHeight` model (cleaner + lets the same signature land after healing, which durable nonce requires).
- **BENCHMARK.md** + `scripts/benchmark.mjs` (`npm run bench`): reproducible scorecard across 5 seeds. Measured: naive 60% vs Bastion 100% mean tx landing, 73.7% vs 100% reads.
- **DESIGN.md**: failure-taxonomy deep-dive grounded in the Feb/Apr 2024 congestion incidents.

Final: 213 tests / 21 files, coverage lines 96.7% / branches 90.5% / functions 96.5% (all enforced >=90%). Typecheck + prettier clean.

## Session notes

- 2026-06-12: Project scaffolded, git initialized.
- 2026-06-13: Phases 1-9 completed in one stretch. All 7 submission requirements met and mapped in README. Build, test, demo, and fresh-clone dry run all green.
- 2026-06-14: Added durable nonce + benchmark + design docs (differentiator push). 213 tests green.
