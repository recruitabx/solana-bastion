/**
 * `bastion monitor`: a live RPC health dashboard.
 *
 * Probes every endpoint on an interval, maintains the same health model the SDK uses
 * (EWMA latency, success window, slot lag), and renders a redrawing table. Optionally watches
 * a transaction signature across the same endpoints.
 */
import { EndpointHealth } from '../health';
import { createEndpointTransport } from '../http';
import { CLEAR_FRAME, formatMs, paletteFor, renderTable, type Palette } from './ansi';
import type { CliIo } from './io';

export type MonitorOptions = Readonly<{
  endpoints: readonly string[];
  intervalMs?: number;
  /** Number of probe rounds; Infinity until interrupted when omitted. */
  iterations?: number;
  watchSignature?: string;
  timeoutMs?: number;
  /** Cooperative stop signal (wired to SIGINT by the bin entry). */
  shouldStop?: () => boolean;
}>;

type EndpointMonitorState = {
  url: string;
  health: EndpointHealth;
  version: string | undefined;
  slot: bigint | undefined;
  recentLatencies: number[];
  consecutiveFailures: number;
};

const SPARK_CHARS = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'];

export function sparkline(samples: readonly number[], width = 12): string {
  if (samples.length === 0) return '-';
  const window = samples.slice(-width);
  const max = Math.max(...window, 1);
  return window.map((sample) => SPARK_CHARS[Math.min(7, Math.floor((sample / max) * 7))]).join('');
}

export function renderMonitorFrame(
  states: readonly EndpointMonitorState[],
  watch: { signature: string; status: string } | undefined,
  iteration: number,
  palette: Palette,
): string {
  const maxSlot = states.reduce<bigint>(
    (max, state) => (state.slot !== undefined && state.slot > max ? state.slot : max),
    0n,
  );
  const rows: string[][] = [['ENDPOINT', 'STATE', 'SCORE', 'EWMA', 'LATENCY', 'SLOT', 'LAG']];
  for (const state of states) {
    const score = state.health.score(maxSlot);
    const lag = state.health.slotLag(maxSlot) ?? 0n;
    const label =
      state.consecutiveFailures >= 3
        ? palette.red('DOWN')
        : score < 0.5
          ? palette.yellow('DEGRADED')
          : palette.green('HEALTHY');
    rows.push([
      state.url.length > 44 ? `${state.url.slice(0, 41)}...` : state.url,
      label,
      score.toFixed(2),
      formatMs(state.health.ewmaLatencyMs),
      sparkline(state.recentLatencies),
      state.slot?.toString() ?? '-',
      lag > 0n ? palette.yellow(`-${lag}`) : '0',
    ]);
  }
  const lines = [
    palette.bold('bastion monitor') + palette.dim(`  tick ${iteration}  (ctrl+c to exit)`),
    '',
    renderTable(rows),
  ];
  if (watch) {
    lines.push('', `${palette.bold('watching')} ${watch.signature}: ${watch.status}`);
  }
  return `${lines.join('\n')}\n`;
}

export async function runMonitor(options: MonitorOptions, io: CliIo): Promise<number> {
  const palette = paletteFor(io.isTty);
  const intervalMs = options.intervalMs ?? 2_000;
  const timeoutMs = options.timeoutMs ?? 4_000;
  const iterations = options.iterations ?? Number.POSITIVE_INFINITY;

  const states: EndpointMonitorState[] = options.endpoints.map((url) => ({
    consecutiveFailures: 0,
    health: new EndpointHealth(),
    recentLatencies: [],
    slot: undefined,
    url,
    version: undefined,
  }));
  const transports = options.endpoints.map((url) => createEndpointTransport({ url }));

  for (let iteration = 1; iteration <= iterations; iteration++) {
    if (options.shouldStop?.()) break;
    await Promise.all(
      states.map(async (state, index) => {
        const startedAt = io.now();
        try {
          const envelope = await transports[index]!<{ result?: number | bigint }>({
            payload: { id: 1, jsonrpc: '2.0', method: 'getSlot', params: [] },
            signal: AbortSignal.timeout(timeoutMs),
          });
          const latency = io.now() - startedAt;
          state.health.recordSuccess(latency);
          state.recentLatencies.push(latency);
          if (state.recentLatencies.length > 30) state.recentLatencies.shift();
          state.consecutiveFailures = 0;
          const slot = envelope.result;
          if (typeof slot === 'bigint') state.slot = slot;
          else if (typeof slot === 'number') state.slot = BigInt(slot);
          if (state.slot !== undefined) state.health.observeSlot(state.slot);
        } catch {
          state.health.recordFailure(io.now() - startedAt);
          state.consecutiveFailures += 1;
        }
      }),
    );

    let watch: { signature: string; status: string } | undefined;
    if (options.watchSignature) {
      watch = { signature: options.watchSignature, status: 'unknown' };
      const healthy = states.find((state) => state.consecutiveFailures === 0);
      if (healthy) {
        try {
          const envelope = await transports[states.indexOf(healthy)]!<{
            result?: { value?: ({ confirmationStatus?: string; err?: unknown } | null)[] };
          }>({
            payload: {
              id: 1,
              jsonrpc: '2.0',
              method: 'getSignatureStatuses',
              params: [[options.watchSignature]],
            },
            signal: AbortSignal.timeout(timeoutMs),
          });
          const status = envelope.result?.value?.[0];
          watch.status = status
            ? status.err
              ? palette.red(`failed on-chain (${JSON.stringify(status.err)})`)
              : palette.green(status.confirmationStatus ?? 'processed')
            : palette.dim('not found (yet)');
        } catch {
          watch.status = palette.yellow('status check failed');
        }
      }
    }

    const frame = renderMonitorFrame(states, watch, iteration, palette);
    io.write(io.isTty ? CLEAR_FRAME + frame : frame);
    if (iteration < iterations && !options.shouldStop?.()) await io.sleep(intervalMs);
  }
  return 0;
}
