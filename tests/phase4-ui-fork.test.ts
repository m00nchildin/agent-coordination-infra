import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeAdapter } from '../src/adapters/fake-adapter.js';
import { GaplessEventBus } from '../src/events/event-bus.js';
import { CoordinatorRuntime, LocalNodeTransport } from '../src/runtime/coordinator.js';
import { buildApp } from '../src/server/app.js';
import { CoordinationStore } from '../src/store/database.js';

function waitUntil(predicate: () => boolean, timeoutMs = 6000, intervalMs = 15): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer);
        resolve();
        return;
      }
      if (Date.now() - start > timeoutMs) {
        clearInterval(timer);
        reject(new Error(`Condition not met within ${timeoutMs}ms`));
      }
    }, intervalMs);
  });
}

describe('Phase 4: Web Observation Panel, Graph Inspection & Breakpoint Fork', () => {
  let tmpDir: string;
  let dbPath: string;
  let store: CoordinationStore;
  let eventBus: GaplessEventBus;
  let transport: LocalNodeTransport;
  let runtime: CoordinatorRuntime;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-phase4-'));
    dbPath = path.join(tmpDir, 'test.db');
    store = new CoordinationStore(dbPath);
    eventBus = new GaplessEventBus(store);
    transport = new LocalNodeTransport();
    transport.registerAdapter(new FakeAdapter());
    runtime = new CoordinatorRuntime(store, eventBus, transport);
  });

  afterEach(async () => {
    await transport.shutdown();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('serves the observation console UI, workflow graph snapshot, and executes Breakpoint Fork', async () => {
    const app = await buildApp(runtime);

    // 1. Minimal Observation UI served at / and /ui
    const uiRes = await app.inject({ method: 'GET', url: '/' });
    expect(uiRes.statusCode).toBe(200);
    expect(uiRes.headers['content-type']).toContain('text/html');
    expect(uiRes.body).toContain('Causal Task DAG');
    expect(uiRes.body).toContain('Breakpoint Fork');

    // 2. Create workflow + crashing task
    const wf = runtime.createWorkflow({
      principalId: 'tester',
      goal: 'Observation & Fork test',
      maxDepth: 3,
      maxTokens: 100_000,
      ttlMs: 60_000
    }).data;

    const failedTask = await runtime.createAndDispatchTask({
      principalId: 'tester',
      workflowId: wf.id,
      agentType: 'fake',
      prompt: 'Original attempt that crashes',
      selector: { stage: 'build' },
      dependsOn: [],
      adapterConfig: { scenario: 'crash', delayMs: 5 }
    });
    await waitUntil(() => store.getTask(failedTask.data.task.id)?.state === 'FAILED');

    // 3. Breakpoint Fork from the failed task with a revised prompt
    const forkRes = await app.inject({
      method: 'POST',
      url: `/v1/tasks/${failedTask.data.task.id}/fork`,
      headers: { 'x-principal-id': 'operator', 'idempotency-key': 'fork-001' },
      payload: {
        prompt: 'Retry with fixed config',
        forkAfterSeq: 3,
        adapterConfig: { scenario: 'normal', delayMs: 5 }
      }
    });
    expect(forkRes.statusCode).toBe(201);
    const forkedTaskId = forkRes.json().task.id as string;
    await waitUntil(() => store.getTask(forkedTaskId)?.state === 'SUCCEEDED');

    // 4. Verify graph snapshot & events include both original and forked tasks
    const graphRes = await app.inject({ method: 'GET', url: `/v1/workflows/${wf.id}/graph` });
    expect(graphRes.statusCode).toBe(200);
    const graph = graphRes.json();
    expect(graph.tasks.length).toBe(2);
    expect(graph.runs.length).toBe(2);

    const eventsRes = await app.inject({ method: 'GET', url: `/v1/workflows/${wf.id}/events?afterSeq=0` });
    expect(eventsRes.statusCode).toBe(200);
    const events = eventsRes.json() as Array<{ type: string; payload: Record<string, unknown> }>;
    const forkEvent = events.find((e) => e.type === 'task.forked');
    expect(forkEvent).toBeDefined();
    expect(forkEvent?.payload.sourceTaskId).toBe(failedTask.data.task.id);
    expect(forkEvent?.payload.forkAfterSeq).toBe(3);

    await app.close();
  });
});
