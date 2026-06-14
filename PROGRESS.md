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
- [ ] Phase 9 - Hardening: coverage >=90%, flake check x3, README/SUBMISSION, fresh-clone dry run (in progress)

## Decisions / deviations from spec

- 2026-06-12: Prettier + strict `tsc --noEmit` instead of ESLint. eslint@10 + typescript-eslint compatibility is an untested combo; lint risk does not belong in the judge path. CI runs format:check + typecheck + test.
- 2026-06-12: TypeScript pinned to ~5.9.3 (not 6.x) to stay inside kit's tested peer range and tooling support.
- 2026-06-12: Mock cluster is HTTP-only (no WS server) to keep the package dependency-free on `ws`. Confirmation engine is polling-first; the WS acceleration path is unit-tested via an injected fake subscription function. Node has a WebSocket client but no built-in server; adding `ws` as a runtime dep of the exported testing harness is not worth it.
- 2026-06-12: Versions installed at scaffold: vitest 4.1.8, tsup 8.5.1, @solana-program/compute-budget 0.15.0, @solana-program/system 0.12.2.

## Session notes

- 2026-06-12: Project scaffolded, git initialized.
