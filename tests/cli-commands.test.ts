/** Command-level CLI tests: doctor, monitor, and the chaos demo against the mock cluster. */
import { afterEach, describe, expect, it } from 'vitest';

import { runChaos } from '../src/cli/chaos';
import { runDoctor } from '../src/cli/doctor';
import { captureIo } from '../src/cli/io';
import { runMonitor } from '../src/cli/monitor';
import { createMockCluster, type MockCluster } from '../src/testing';

let cluster: MockCluster | undefined;
afterEach(async () => {
  await cluster?.close();
  cluster = undefined;
});

describe('bastion doctor', () => {
  it('reports healthy endpoints and exits 0', async () => {
    cluster = await createMockCluster({ endpointCount: 2, slotMs: 20 });
    const io = captureIo();
    const exitCode = await runDoctor({ endpoints: cluster.urls, rounds: 3 }, io);
    expect(exitCode).toBe(0);
    const output = io.output();
    expect(output).toContain('ENDPOINT');
    expect(output).toContain('OK');
    expect(output).toContain('2.3.0');
    expect(output).toContain('All endpoints healthy.');
  });

  it('flags unreachable and lagging endpoints and exits 1', async () => {
    cluster = await createMockCluster({ endpointCount: 3, slotMs: 0 });
    cluster.ledger.advanceSlots(200);
    cluster.endpoints[1]!.setFaults({ slotLag: 120 });
    await cluster.endpoints[2]!.kill();
    const io = captureIo();
    const exitCode = await runDoctor({ endpoints: cluster.urls, rounds: 2, timeoutMs: 1_000 }, io);
    expect(exitCode).toBe(1);
    const output = io.output();
    expect(output).toContain('UNREACHABLE');
    expect(output).toContain('UNHEALTHY');
    expect(output).toContain('Problems detected.');
  });
});

describe('bastion monitor', () => {
  it('renders health frames and watches a signature', async () => {
    cluster = await createMockCluster({ endpointCount: 2, slotMs: 20 });
    // Land a transaction so the watcher has something to find.
    const wire = Buffer.concat([Buffer.from([1]), Buffer.alloc(64, 8), Buffer.from([0])]).toString(
      'base64',
    );
    const sendResponse = await fetch(cluster.urls[0]!, {
      body: JSON.stringify({
        id: 1,
        jsonrpc: '2.0',
        method: 'sendTransaction',
        params: [wire, { encoding: 'base64' }],
      }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    });
    const { result: signature } = (await sendResponse.json()) as { result: string };

    const io = captureIo();
    const exitCode = await runMonitor(
      {
        endpoints: cluster.urls,
        intervalMs: 30,
        iterations: 3,
        watchSignature: signature,
      },
      io,
    );
    expect(exitCode).toBe(0);
    const output = io.output();
    expect(output).toContain('bastion monitor');
    expect(output).toContain('HEALTHY');
    expect(output).toContain('watching');
    expect(output).toMatch(/confirmed|processed|finalized/);
  });

  it('marks dead endpoints DOWN and honors shouldStop', async () => {
    cluster = await createMockCluster({ endpointCount: 2, slotMs: 20 });
    await cluster.endpoints[1]!.kill();
    const io = captureIo();
    let ticks = 0;
    const exitCode = await runMonitor(
      {
        endpoints: cluster.urls,
        intervalMs: 10,
        iterations: 100,
        timeoutMs: 500,
        shouldStop: () => ++ticks > 8,
      },
      io,
    );
    expect(exitCode).toBe(0);
    expect(io.output()).toContain('DOWN');
  });
});

describe('bastion chaos (the demo)', () => {
  it(
    'runs the naive-vs-bastion comparison and prints a truthful report',
    { timeout: 60_000 },
    async () => {
      const io = captureIo();
      const exitCode = await runChaos({ duration: 5, seed: 42 }, io);
      expect(exitCode).toBe(0);
      const output = io.output();
      expect(output).toContain('chaos report');
      expect(output).toContain('naive');
      expect(output).toContain('bastion');
      expect(output).toContain('verdict');
      expect(output).toContain('resilience machinery');

      // Parse the JSON twin of the run for hard assertions.
      const jsonIo = captureIo();
      await runChaos({ duration: 5, seed: 42, json: true }, jsonIo);
      const report = JSON.parse(jsonIo.output()) as {
        naive: {
          reads: { ok: number; failed: number };
          sends: { confirmed: number; failed: number };
        };
        bastion: {
          reads: { ok: number; failed: number };
          sends: { confirmed: number; failed: number };
        };
        resilience: { retries: number; hedges: number };
      };
      const naiveReads = report.naive.reads.ok + report.naive.reads.failed;
      const bastionReads = report.bastion.reads.ok + report.bastion.reads.failed;
      expect(naiveReads).toBeGreaterThanOrEqual(10);
      expect(bastionReads).toBeGreaterThanOrEqual(10);
      expect(report.bastion.sends.confirmed + report.bastion.sends.failed).toBeGreaterThanOrEqual(
        1,
      );

      // The whole point: same network, same workload, better outcomes.
      const naiveReadRate = report.naive.reads.ok / naiveReads;
      const bastionReadRate = report.bastion.reads.ok / bastionReads;
      expect(bastionReadRate).toBeGreaterThanOrEqual(naiveReadRate);
      expect(bastionReadRate).toBeGreaterThan(0.9);
      expect(report.resilience.retries + report.resilience.hedges).toBeGreaterThan(0);
    },
  );
});
