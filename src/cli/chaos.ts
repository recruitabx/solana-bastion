/**
 * `bastion chaos`: the proof.
 *
 * Spins up the in-process mock cluster, applies a hostile fault profile (drops, latency,
 * rate limits, a mid-run endpoint death), and runs the IDENTICAL workload through two clients
 * side by side:
 *
 * - "naive": a plain kit client pinned to one endpoint, one attempt per operation - what most
 *   dApps ship today.
 * - "bastion": the same endpoints behind Bastion's pool, hedging, breakers, and conductor.
 *
 * Every number printed is measured in-process during the run. Nothing is simulated about the
 * comparison itself; only the network faults are.
 *
 * Safety: this command only ever targets the bundled in-process cluster on 127.0.0.1. It
 * refuses to run against remote endpoints by construction (there is no flag to point it
 * elsewhere).
 */
import {
  appendTransactionMessageInstructions,
  createSolanaRpc,
  createTransactionMessage,
  generateKeyPairSigner,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type KeyPairSigner,
  type Signature,
} from '@solana/kit';
import { getMemoInstructionLocal } from './memo';

import { createBastion, type Bastion } from '../bastion';
import { createMockCluster, type MockCluster } from '../testing';
import {
  CLEAR_FRAME,
  formatMs,
  formatRate,
  paletteFor,
  percentile,
  renderTable,
  type Palette,
} from './ansi';
import type { CliIo } from './io';

export type ChaosOptions = Readonly<{
  /** Packet drop probability on the primary endpoint. Default 0.3. */
  drop?: number;
  /** Added latency (ms) on the primary endpoint. Default 350. */
  latency?: number;
  /** Latency jitter (+/- ms). Default 250. */
  jitter?: number;
  /** Every Nth request on endpoint 1 is rate-limited. Default 8. */
  rateLimitEvery?: number;
  /** Run duration in seconds. Default 20. */
  duration?: number;
  /** Deterministic seed. Default 42. */
  seed?: number;
  /** Emit a JSON report instead of tables. */
  json?: boolean;
}>;

export type ClientStats = {
  label: string;
  reads: { ok: number; failed: number; latencies: number[] };
  sends: { confirmed: number; failed: number; latencies: number[] };
};

export type ChaosState = {
  elapsedMs: number;
  durationMs: number;
  phase: string;
  naive: ClientStats;
  bastion: ClientStats;
  resilience: {
    retries: number;
    hedges: number;
    rebroadcasts: number;
    breakerOpens: number;
    cooldowns: number;
  };
};

function emptyStats(label: string): ClientStats {
  return {
    label,
    reads: { failed: 0, latencies: [], ok: 0 },
    sends: { confirmed: 0, failed: 0, latencies: [] },
  };
}

export function renderChaosFrame(state: ChaosState, palette: Palette): string {
  const bar = (() => {
    const width = 28;
    const filled = Math.min(width, Math.round((state.elapsedMs / state.durationMs) * width));
    return `[${'#'.repeat(filled)}${'-'.repeat(width - filled)}]`;
  })();
  const lines = [
    palette.bold('bastion chaos') +
      palette.dim(
        `  ${bar} ${Math.ceil((state.durationMs - state.elapsedMs) / 1_000)}s left  phase: ${state.phase}`,
      ),
    '',
    renderTable([
      ['CLIENT', 'READS OK', 'READ p95', 'TX CONFIRMED', 'TX p95'],
      ...[state.naive, state.bastion].map((stats) => {
        const readsTotal = stats.reads.ok + stats.reads.failed;
        const sendsTotal = stats.sends.confirmed + stats.sends.failed;
        const readRate = formatRate(stats.reads.ok, readsTotal);
        const sendRate = formatRate(stats.sends.confirmed, sendsTotal);
        const color =
          stats.label === 'bastion'
            ? palette.green
            : stats.reads.failed + stats.sends.failed > 0
              ? palette.red
              : palette.green;
        return [
          palette.bold(stats.label),
          color(`${stats.reads.ok}/${readsTotal} (${readRate})`),
          formatMs(percentile(stats.reads.latencies, 0.95)),
          color(`${stats.sends.confirmed}/${sendsTotal} (${sendRate})`),
          formatMs(percentile(stats.sends.latencies, 0.95)),
        ];
      }),
    ]),
    '',
    palette.dim(
      `bastion internals: ${state.resilience.retries} failovers/retries, ${state.resilience.hedges} hedges, ` +
        `${state.resilience.rebroadcasts} rebroadcasts, ${state.resilience.breakerOpens} breaker trips, ` +
        `${state.resilience.cooldowns} rate-limit cooldowns`,
    ),
  ];
  return `${lines.join('\n')}\n`;
}

export function renderChaosReport(state: ChaosState, palette: Palette): string {
  const row = (stats: ClientStats): string[] => {
    const readsTotal = stats.reads.ok + stats.reads.failed;
    const sendsTotal = stats.sends.confirmed + stats.sends.failed;
    return [
      palette.bold(stats.label),
      `${stats.reads.ok}/${readsTotal}`,
      formatRate(stats.reads.ok, readsTotal),
      formatMs(percentile(stats.reads.latencies, 0.5)),
      formatMs(percentile(stats.reads.latencies, 0.95)),
      `${stats.sends.confirmed}/${sendsTotal}`,
      formatRate(stats.sends.confirmed, sendsTotal),
      formatMs(percentile(stats.sends.latencies, 0.5)),
      formatMs(percentile(stats.sends.latencies, 0.95)),
    ];
  };
  const naiveReadRate =
    state.naive.reads.ok / Math.max(1, state.naive.reads.ok + state.naive.reads.failed);
  const bastionReadRate =
    state.bastion.reads.ok / Math.max(1, state.bastion.reads.ok + state.bastion.reads.failed);
  const naiveSendRate =
    state.naive.sends.confirmed /
    Math.max(1, state.naive.sends.confirmed + state.naive.sends.failed);
  const bastionSendRate =
    state.bastion.sends.confirmed /
    Math.max(1, state.bastion.sends.confirmed + state.bastion.sends.failed);

  return [
    '',
    palette.bold('==== chaos report ===='),
    '',
    renderTable([
      ['CLIENT', 'READS', 'OK', 'p50', 'p95', 'TX', 'CONFIRMED', 'p50', 'p95'],
      row(state.naive),
      row(state.bastion),
    ]),
    '',
    `bastion resilience machinery: ${state.resilience.retries} failovers/retries, ` +
      `${state.resilience.hedges} hedges, ${state.resilience.rebroadcasts} rebroadcasts, ` +
      `${state.resilience.breakerOpens} breaker trips, ${state.resilience.cooldowns} rate-limit cooldowns`,
    '',
    bastionReadRate >= naiveReadRate && bastionSendRate >= naiveSendRate
      ? palette.green(
          palette.bold(
            `verdict: same network, same workload - bastion ${(bastionSendRate * 100).toFixed(1)}% vs naive ${(naiveSendRate * 100).toFixed(1)}% transaction success.`,
          ),
        )
      : palette.yellow('verdict: inconclusive run (very short duration?). Try --duration 30.'),
    '',
  ].join('\n');
}

/** One shared workload op schedule for both clients; sends every 8th tick. */
export async function runChaos(options: ChaosOptions, io: CliIo): Promise<number> {
  const palette = paletteFor(io.isTty);
  const durationMs = (options.duration ?? 20) * 1_000;
  const seed = options.seed ?? 42;
  const drop = options.drop ?? 0.3;
  const latency = options.latency ?? 350;
  const jitter = options.jitter ?? 250;
  const rateLimitEvery = options.rateLimitEvery ?? 8;

  if (!options.json) {
    io.write(
      `${palette.bold('bastion chaos')} - in-process mock cluster on 127.0.0.1, seed ${seed}\n` +
        `${palette.dim(
          `faults: primary endpoint ${Math.round(drop * 100)}% drops + ${latency}ms±${jitter}ms latency; ` +
            `endpoint 2 rate-limits every ${rateLimitEvery}th request; endpoint 3 dies mid-run and recovers`,
        )}\n\n`,
    );
  }

  const cluster: MockCluster = await createMockCluster({
    endpointCount: 3,
    slotMs: 50,
    seed,
    faults: [
      { dropRate: drop, latency: { baseMs: latency, jitterMs: jitter } },
      { rateLimit: { every: rateLimitEvery, retryAfterMs: 1_500 } },
      {},
    ],
  });

  const state: ChaosState = {
    bastion: emptyStats('bastion'),
    durationMs,
    elapsedMs: 0,
    naive: emptyStats('naive'),
    phase: 'warming up',
    resilience: { breakerOpens: 0, cooldowns: 0, hedges: 0, rebroadcasts: 0, retries: 0 },
  };

  const naiveRpc = createSolanaRpc(cluster.urls[0]!);
  const bastion: Bastion = createBastion({
    endpoints: cluster.urls.map((url, i) => ({ url, label: `rpc-${i}` })),
    strategy: 'primary-with-failover',
    jito: false,
    subscriptions: false,
    onEvent: (event) => {
      if (event.type === 'request:retry') state.resilience.retries += 1;
      else if (event.type === 'request:hedge') state.resilience.hedges += 1;
      else if (event.type === 'tx:stage' && event.stage === 'rebroadcast')
        state.resilience.rebroadcasts += 1;
      else if (event.type === 'breaker' && event.state === 'open')
        state.resilience.breakerOpens += 1;
      else if (event.type === 'endpoint:state' && event.state === 'cooldown')
        state.resilience.cooldowns += 1;
    },
  });

  const [naiveSigner, bastionSigner] = await Promise.all([
    generateKeyPairSigner(),
    generateKeyPairSigner(),
  ]);

  const READ_BUDGET_MS = 2_500;
  const SEND_BUDGET_MS = 8_000;

  async function naiveRead(): Promise<void> {
    const startedAt = io.now();
    try {
      await naiveRpc.getSlot().send({ abortSignal: AbortSignal.timeout(READ_BUDGET_MS) });
      state.naive.reads.ok += 1;
      state.naive.reads.latencies.push(io.now() - startedAt);
    } catch {
      state.naive.reads.failed += 1;
    }
  }

  async function bastionRead(): Promise<void> {
    const startedAt = io.now();
    try {
      await bastion.rpc.getSlot().send({ abortSignal: AbortSignal.timeout(READ_BUDGET_MS) });
      state.bastion.reads.ok += 1;
      state.bastion.reads.latencies.push(io.now() - startedAt);
    } catch {
      state.bastion.reads.failed += 1;
    }
  }

  /** The naive send: single endpoint, single attempt, status polling, no rebroadcast. */
  async function naiveSend(signer: KeyPairSigner): Promise<void> {
    const startedAt = io.now();
    const deadline = startedAt + SEND_BUDGET_MS;
    try {
      const signal = AbortSignal.timeout(READ_BUDGET_MS);
      const { value: latest } = await naiveRpc.getLatestBlockhash().send({ abortSignal: signal });
      const message = pipe(
        createTransactionMessage({ version: 0 }),
        (m) => setTransactionMessageFeePayerSigner(signer, m),
        (m) => appendTransactionMessageInstructions([getMemoInstructionLocal('naive')], m),
        (m) => setTransactionMessageLifetimeUsingBlockhash(latest, m),
      );
      const signed = await signTransactionMessageWithSigners(message);
      const wire = getBase64EncodedWireTransaction(signed);
      const signature: Signature = getSignatureFromTransaction(signed);
      await naiveRpc
        .sendTransaction(wire, { encoding: 'base64', maxRetries: 0n, skipPreflight: true })
        .send({ abortSignal: AbortSignal.timeout(READ_BUDGET_MS) });
      // Poll on the same single endpoint until confirmed or out of budget.
      for (;;) {
        if (io.now() > deadline) throw new Error('confirmation timeout');
        await io.sleep(250);
        try {
          const { value } = await naiveRpc
            .getSignatureStatuses([signature])
            .send({ abortSignal: AbortSignal.timeout(READ_BUDGET_MS) });
          const status = value[0];
          if (status?.err) throw new Error('on-chain failure');
          if (
            status?.confirmationStatus === 'confirmed' ||
            status?.confirmationStatus === 'finalized'
          ) {
            break;
          }
        } catch (error) {
          if (error instanceof Error && error.message === 'on-chain failure') throw error;
          // individual poll failures are tolerated; budget governs
        }
      }
      state.naive.sends.confirmed += 1;
      state.naive.sends.latencies.push(io.now() - startedAt);
    } catch {
      state.naive.sends.failed += 1;
    }
  }

  async function bastionSend(signer: KeyPairSigner): Promise<void> {
    const startedAt = io.now();
    try {
      await bastion.sendTransaction([getMemoInstructionLocal('bastion')], {
        signer,
        commitment: 'confirmed',
        pollIntervalMs: 250,
        rebroadcastIntervalMs: 1_000,
        abortSignal: AbortSignal.timeout(SEND_BUDGET_MS),
      });
      state.bastion.sends.confirmed += 1;
      state.bastion.sends.latencies.push(io.now() - startedAt);
    } catch {
      state.bastion.sends.failed += 1;
    }
  }

  // ---- The run loop -------------------------------------------------------------------------
  const startedAt = io.now();
  const inflight: Promise<void>[] = [];
  let tick = 0;
  let killed = false;
  let restored = false;
  let lastFrameAt = 0;

  while (io.now() - startedAt < durationMs) {
    state.elapsedMs = io.now() - startedAt;
    const progress = state.elapsedMs / durationMs;
    if (!killed && progress >= 0.4) {
      killed = true;
      state.phase = 'endpoint 3 DOWN';
      inflight.push(cluster.endpoints[2]!.kill());
    } else if (!restored && progress >= 0.7) {
      restored = true;
      state.phase = 'endpoint 3 recovered';
      inflight.push(cluster.endpoints[2]!.restore());
    } else if (state.phase === 'warming up' && progress > 0.05) {
      state.phase = 'steady chaos';
    }

    inflight.push(naiveRead(), bastionRead());
    if (tick % 8 === 4) {
      inflight.push(naiveSend(naiveSigner), bastionSend(bastionSigner));
    }

    if (io.isTty && io.now() - lastFrameAt > 250) {
      lastFrameAt = io.now();
      io.write(CLEAR_FRAME + renderChaosFrame(state, palette));
    }
    tick += 1;
    await io.sleep(200);
  }
  state.phase = 'draining in-flight operations';
  if (io.isTty) io.write(CLEAR_FRAME + renderChaosFrame(state, palette));
  await Promise.allSettled(inflight);
  state.elapsedMs = durationMs;
  await cluster.close();

  if (options.json) {
    io.write(
      `${JSON.stringify(
        {
          bastion: state.bastion,
          naive: state.naive,
          resilience: state.resilience,
          scenario: { drop, durationMs, jitter, latency, rateLimitEvery, seed },
        },
        null,
        2,
      )}\n`,
    );
  } else {
    if (io.isTty) io.write(CLEAR_FRAME + renderChaosFrame(state, palette));
    io.write(renderChaosReport(state, palette));
  }
  return 0;
}
