/**
 * `bastion doctor`: one-shot endpoint health report.
 *
 * Probes every endpoint with real reads, measures latency percentiles, compares slots across
 * the set (the fast-but-stale check), and exits non-zero if anything is unhealthy: drop it
 * into CI to gate deploys on RPC health.
 */
import { createEndpointTransport } from '../http';
import { percentile, formatMs, paletteFor, renderTable } from './ansi';
import type { CliIo } from './io';

export type DoctorOptions = Readonly<{
  endpoints: readonly string[];
  rounds?: number;
  timeoutMs?: number;
}>;

export type EndpointReport = {
  url: string;
  reachable: boolean;
  version: string | undefined;
  slot: bigint | undefined;
  slotLag: bigint;
  p50: number | undefined;
  p95: number | undefined;
  failures: number;
  healthError: string | undefined;
};

type Envelope = { error?: { code?: number; message?: string }; result?: unknown };

async function probe(
  url: string,
  rounds: number,
  timeoutMs: number,
  now: () => number,
): Promise<EndpointReport> {
  const transport = createEndpointTransport({ url });
  const report: EndpointReport = {
    failures: 0,
    healthError: undefined,
    p50: undefined,
    p95: undefined,
    reachable: false,
    slot: undefined,
    slotLag: 0n,
    url,
    version: undefined,
  };
  const call = async (method: string, params: unknown[] = []): Promise<Envelope> =>
    transport<Envelope>({
      payload: { id: 1, jsonrpc: '2.0', method, params },
      signal: AbortSignal.timeout(timeoutMs),
    });

  try {
    const version = await call('getVersion');
    report.reachable = true;
    const core = (version.result as { 'solana-core'?: string } | undefined)?.['solana-core'];
    if (typeof core === 'string') report.version = core;
  } catch {
    report.failures += 1;
    return report;
  }

  const health = await call('getHealth').catch(() => undefined);
  if (health?.error) report.healthError = health.error.message ?? `code ${health.error.code}`;

  const latencies: number[] = [];
  for (let i = 0; i < rounds; i++) {
    const startedAt = now();
    try {
      const envelope = await call('getSlot');
      latencies.push(now() - startedAt);
      const slot = envelope.result;
      if (typeof slot === 'bigint') report.slot = slot;
      else if (typeof slot === 'number') report.slot = BigInt(slot);
    } catch {
      report.failures += 1;
    }
  }
  report.p50 = percentile(latencies, 0.5);
  report.p95 = percentile(latencies, 0.95);
  return report;
}

export async function runDoctor(options: DoctorOptions, io: CliIo): Promise<number> {
  const palette = paletteFor(io.isTty);
  const rounds = options.rounds ?? 8;
  const timeoutMs = options.timeoutMs ?? 5_000;
  io.write(
    `${palette.bold('bastion doctor')} - probing ${options.endpoints.length} endpoint(s), ${rounds} rounds each\n\n`,
  );

  const reports = await Promise.all(
    options.endpoints.map((url) => probe(url, rounds, timeoutMs, io.now)),
  );
  const maxSlot = reports.reduce<bigint>(
    (max, report) => (report.slot !== undefined && report.slot > max ? report.slot : max),
    0n,
  );
  for (const report of reports) {
    if (report.slot !== undefined && maxSlot > report.slot) report.slotLag = maxSlot - report.slot;
  }

  const rows: string[][] = [
    ['ENDPOINT', 'STATUS', 'VERSION', 'SLOT', 'LAG', 'p50', 'p95', 'FAILURES'],
  ];
  let exitCode = 0;
  for (const report of reports) {
    const unhealthy =
      !report.reachable ||
      report.failures > rounds / 2 ||
      report.healthError !== undefined ||
      report.slotLag > 50n;
    if (unhealthy) exitCode = 1;
    const status = !report.reachable
      ? palette.red('UNREACHABLE')
      : report.healthError
        ? palette.yellow(`UNHEALTHY (${report.healthError})`)
        : unhealthy
          ? palette.yellow('DEGRADED')
          : palette.green('OK');
    rows.push([
      report.url.length > 48 ? `${report.url.slice(0, 45)}...` : report.url,
      status,
      report.version ?? '-',
      report.slot?.toString() ?? '-',
      report.slotLag > 0n ? palette.yellow(`-${report.slotLag}`) : '0',
      formatMs(report.p50),
      formatMs(report.p95),
      report.failures === 0 ? '0' : palette.red(String(report.failures)),
    ]);
  }
  io.write(`${renderTable(rows)}\n\n`);
  io.write(
    exitCode === 0
      ? `${palette.green('All endpoints healthy.')}\n`
      : `${palette.red('Problems detected.')} Bastion would route around the unhealthy endpoints.\n`,
  );
  return exitCode;
}
