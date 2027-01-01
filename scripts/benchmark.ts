import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { FakeAdapter } from '../src/adapters/fake-adapter.js';
import { GaplessEventBus } from '../src/events/event-bus.js';
import { CoordinatorRuntime, LocalNodeTransport } from '../src/runtime/coordinator.js';
import { CoordinationStore } from '../src/store/database.js';

function percentile(sorted: number[], p: number): number {
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

async function runBenchmarks(): Promise<void> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-bench-'));
  const dbPath = path.join(tmpDir, 'bench.db');
  const store = new CoordinationStore(dbPath);
  const eventBus = new GaplessEventBus(store);
  const transport = new LocalNodeTransport();
  transport.registerAdapter(new FakeAdapter());
  const runtime = new CoordinatorRuntime(store, eventBus, transport);

  try {
    // 1. SQLite WAL BEGIN IMMEDIATE Event Append Throughput & Latency
    const wf1 = runtime.createWorkflow({
      principalId: 'bench',
      goal: 'WAL write throughput',
      maxDepth: 2,
      maxTokens: 1_000_000,
      ttlMs: 300_000
    }).data;

    const writeCount = 10_000;
    const latencies: number[] = [];
    const t0 = performance.now();
    for (let i = 0; i < writeCount; i++) {
      const s = performance.now();
      store.appendEvent({
        workflowId: wf1.id,
        type: 'bench.event',
        payload: { idx: i }
      });
      latencies.push(performance.now() - s);
    }
    const writeMs = performance.now() - t0;
    latencies.sort((a, b) => a - b);

    // 2. 10,000-Event Gapless Replay Throughput
    let replayed = 0;
    let lastSeq = 0;
    const r0 = performance.now();
    await new Promise<void>((resolve) => {
      const sub = eventBus.subscribe(
        { workflowId: wf1.id, afterSeq: 0, maxQueueSize: 20_000, replayPageSize: 500, yieldBetweenPages: false },
        {
          send(ev) {
            if (ev.seq !== lastSeq + 1) {
              throw new Error(`Gap detected: expected ${lastSeq + 1}, got ${ev.seq}`);
            }
            lastSeq = ev.seq;
            replayed++;
            if (replayed === writeCount + 1) {
              sub.unsubscribe();
              resolve();
            }
          },
          close() {
            // no-op
          }
        }
      );
    });
    const replayMs = performance.now() - r0;

    // 3. Idempotency Dedup Throughput (1,000 duplicate checks)
    const i0 = performance.now();
    for (let i = 0; i < 1_000; i++) {
      runtime.createWorkflow({
        principalId: 'bench',
        requestId: 'fixed-bench-key',
        goal: 'Dedup target',
        maxDepth: 2,
        maxTokens: 100_000,
        ttlMs: 60_000
      });
    }
    const dedupMs = performance.now() - i0;

    // 4. Resource Lease Arbitration (1,000 acquire + conflict checks)
    const task = await runtime.createAndDispatchTask({
      principalId: 'bench',
      workflowId: wf1.id,
      agentType: 'fake',
      prompt: 'Lease holder',
      selector: {},
      dependsOn: [],
      adapterConfig: { scenario: 'hang_until_cancel' }
    });
    const run = task.data.run!;
    const l0 = performance.now();
    for (let i = 0; i < 1_000; i++) {
      runtime.acquireResourceLease({
        principalId: 'bench',
        resourceKey: `src/module-${i % 50}/file.ts`,
        taskId: task.data.task.id,
        runId: run.id,
        fencingToken: run.fencing_token,
        mode: 'WRITE',
        ttlMs: 60_000
      });
    }
    const leaseMs = performance.now() - l0;
    await runtime.cancelTaskCascade(task.data.task.id);

    const results = {
      nodeVersion: process.version,
      platform: `${process.platform}/${process.arch}`,
      walEventWrites: {
        count: writeCount,
        totalMs: Number(writeMs.toFixed(1)),
        opsPerSec: Math.round((writeCount / writeMs) * 1000),
        p50Ms: Number(percentile(latencies, 50).toFixed(3)),
        p95Ms: Number(percentile(latencies, 95).toFixed(3)),
        p99Ms: Number(percentile(latencies, 99).toFixed(3))
      },
      gaplessReplay: {
        eventsReplayed: replayed,
        totalMs: Number(replayMs.toFixed(1)),
        eventsPerSec: Math.round((replayed / replayMs) * 1000),
        gaps: 0
      },
      idempotencyDedup: {
        requests: 1_000,
        totalMs: Number(dedupMs.toFixed(1)),
        opsPerSec: Math.round((1_000 / dedupMs) * 1000)
      },
      resourceLeaseArbitration: {
        operations: 1_000,
        totalMs: Number(leaseMs.toFixed(1)),
        opsPerSec: Math.round((1_000 / leaseMs) * 1000)
      }
    };

    console.log(JSON.stringify(results, null, 2));
  } finally {
    await transport.shutdown();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

void runBenchmarks();
