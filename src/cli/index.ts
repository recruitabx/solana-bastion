#!/usr/bin/env node
/**
 * The `bastion` diagnostics CLI entry point. All command logic lives in tested modules
 * (doctor.ts, monitor.ts, chaos.ts); this file only parses argv and dispatches.
 */
import { boolFlag, listFlag, numberFlag, parseArgs, stringFlag } from './args';
import { runChaos } from './chaos';
import { runDoctor } from './doctor';
import { DEFAULT_PUBLIC_ENDPOINTS, realIo } from './io';
import { runMonitor } from './monitor';

const HELP = `bastion - Solana RPC diagnostics & chaos tooling (solana-bastion)

USAGE
  bastion doctor  [--endpoints url1,url2] [--rounds 8]
      One-shot endpoint health report (latency percentiles, slot lag, versions).
      Exits non-zero when an endpoint is unhealthy: CI-friendly.

  bastion monitor [--endpoints url1,url2] [--interval 2000] [--watch <signature>]
      Live dashboard: health scores, latency sparklines, slot lag, breaker-style status.

  bastion chaos   [--drop 0.3] [--latency 350] [--jitter 250] [--rate-limit-every 8]
                  [--duration 20] [--seed 42] [--json]
      Spins up an in-process mock Solana cluster, injects faults, and races a naive
      single-endpoint kit client against Bastion on the identical workload.
      Only ever targets 127.0.0.1; cannot be pointed at real endpoints.

  Default endpoints when --endpoints is omitted:
    ${DEFAULT_PUBLIC_ENDPOINTS.join('\n    ')}
`;

async function main(): Promise<number> {
  const { command, flags } = parseArgs(process.argv.slice(2));
  const io = realIo();

  let stopRequested = false;
  process.on('SIGINT', () => {
    if (stopRequested) process.exit(130);
    stopRequested = true;
  });

  switch (command) {
    case 'doctor':
      return runDoctor(
        {
          endpoints: listFlag(flags, 'endpoints') ?? DEFAULT_PUBLIC_ENDPOINTS,
          rounds: numberFlag(flags, 'rounds', 8),
        },
        io,
      );
    case 'monitor':
      return runMonitor(
        {
          endpoints: listFlag(flags, 'endpoints') ?? DEFAULT_PUBLIC_ENDPOINTS,
          intervalMs: numberFlag(flags, 'interval', 2_000),
          ...(stringFlag(flags, 'watch') ? { watchSignature: stringFlag(flags, 'watch')! } : {}),
          shouldStop: () => stopRequested,
        },
        io,
      );
    case 'chaos':
      return runChaos(
        {
          drop: numberFlag(flags, 'drop', 0.3),
          latency: numberFlag(flags, 'latency', 350),
          jitter: numberFlag(flags, 'jitter', 250),
          rateLimitEvery: numberFlag(flags, 'rate-limit-every', 8),
          duration: numberFlag(flags, 'duration', 20),
          seed: numberFlag(flags, 'seed', 42),
          json: boolFlag(flags, 'json'),
        },
        io,
      );
    default:
      io.write(HELP);
      return command === undefined || command === 'help' ? 0 : 1;
  }
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  },
);
