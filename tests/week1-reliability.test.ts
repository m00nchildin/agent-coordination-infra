import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeAdapter } from '../src/adapters/fake-adapter.js';
import { GaplessEventBus } from '../src/events/event-bus.js';
import { WS_CLOSE_BACKPRESSURE, type StoredEvent } from '../src/protocol/types.js';
import { CoordinatorRuntime, LocalNodeTransport } from '../src/runtime/coordinator.js';
import { buildApp } from '../src/server/app.js';
import { CoordinationStore } from '../src/store/database.js';

function waitUntil(predicate: () => boolean, timeoutMs = 8000, intervalMs = 15): Promise<void> {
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

describe('Week 1 Core Reliability & Chaos Acceptance Suite', () => {
  let tmpDir: string;
  let dbPath: string;
  let store: CoordinationStore;
  let eventBus: GaplessEventBus;
  let transport: LocalNodeTransport;
  let fakeAdapter: FakeAdapter;
  let runtime: CoordinatorRuntime;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-v01-'));
    dbPath = path.join(tmpDir, 'test.db');
    store = new CoordinationStore(dbPath);
    eventBus = new GaplessEventBus(store);
    transport = new LocalNodeTransport();
    fakeAdapter = new FakeAdapter();
    transport.registerAdapter(fakeAdapter);
    runtime = new CoordinatorRuntime(store, eventBus, transport, { errorLoopThreshold: 3 });
  });

  afterEach(async () => {
    await transport.shutdown();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('1. Enforces strong idempotency (20 concurrent identical requests = 1 run) & 409 on payload tamper / concurrent active run', async () => {
    const app = await buildApp(runtime);
    const wfRes = runtime.createWorkflow({
      principalId: 'tester',
      goal: 'Idempotency verification',
      maxDepth: 3,
      maxTokens: 100_000,
      ttlMs: 60_000
    });

    const payload = {
      workflowId: wfRes.data.id,
      agentType: 'fake',
      prompt: 'Run long task',
      adapterConfig: { scenario: 'hang_until_cancel' }
    };

    // Fire 20 concurrent requests with the exact same Idempotency-Key
    const responses = await Promise.all(
      Array.from({ length: 20 }, () =>
        app.inject({
          method: 'POST',
          url: '/v1/tasks',
          headers: {
            'x-principal-id': 'tester',
            'idempotency-key': 'idem-key-001'
          },
          payload
        })
      )
    );

    expect(responses.every((r) => r.statusCode === 201)).toBe(true);
    const taskIds = new Set(responses.map((r) => r.json().task.id));
    expect(taskIds.size).toBe(1);

    const taskId = [...taskIds][0];
    expect(store.countRunsForTask(taskId)).toBe(1);

    // Reusing the same Idempotency-Key with modified payload MUST return 409
    const tampered = await app.inject({
      method: 'POST',
      url: '/v1/tasks',
      headers: {
        'x-principal-id': 'tester',
        'idempotency-key': 'idem-key-001'
      },
      payload: { ...payload, prompt: 'Tampered prompt!' }
    });
    expect(tampered.statusCode).toBe(409);
    expect(tampered.json().code).toBe('IDEMPOTENCY_CONFLICT');

    // Trying to start a second concurrent Run on the same Task with a new key MUST return 409
    const secondRun = await app.inject({
      method: 'POST',
      url: `/v1/tasks/${taskId}/runs`,
      headers: {
        'x-principal-id': 'tester',
        'idempotency-key': 'idem-key-002'
      },
      payload: { prompt: 'Concurrent second prompt' }
    });
    expect(secondRun.statusCode).toBe(409);
    expect(secondRun.json().code).toBe('ACTIVE_RUN_EXISTS');

    await runtime.cancelTaskCascade(taskId);
    await app.close();
  });

  it('2. Delivers 10,000 burst events with 0 gaps and 0 duplicates across 20 random disconnects/reconnects', async () => {
    const wf = runtime.createWorkflow({
      principalId: 'tester',
      goal: 'Gapless replay stress test',
      maxDepth: 2,
      maxTokens: 500_000,
      ttlMs: 120_000
    }).data;

    const receivedSeqs: number[] = [];
    const seen = new Set<number>();
    let lastSeq = 0;

    const connect = () =>
      eventBus.subscribe(
        { workflowId: wf.id, afterSeq: lastSeq, maxQueueSize: 20_000, replayPageSize: 250 },
        {
          send(ev: StoredEvent) {
            expect(seen.has(ev.seq)).toBe(false);
            seen.add(ev.seq);
            receivedSeqs.push(ev.seq);
            lastSeq = ev.seq;
          },
          close() {
            // no-op
          }
        }
      );

    let sub = connect();

    const created = await runtime.createAndDispatchTask({
      principalId: 'tester',
      workflowId: wf.id,
      agentType: 'fake',
      prompt: 'Emit 10,000 events',
      selector: {},
      dependsOn: [],
      adapterConfig: { scenario: 'high_volume_events', eventCount: 10_000, yieldEvery: 200 }
    });

    // Randomly disconnect & reconnect 20 times while 10,000 events are being persisted & streamed
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 8));
      sub.unsubscribe();
      sub = connect();
    }

    // Total events: workflow.created(1) + task.created(2) + run.started(3) + 10000 deltas + run.completed(10004)
    const expectedTotal = 10_004;
    await waitUntil(() => receivedSeqs.length === expectedTotal, 15_000);
    sub.unsubscribe();

    expect(store.getTask(created.data.task.id)?.state).toBe('SUCCEEDED');
    expect(receivedSeqs.length).toBe(expectedTotal);
    for (let i = 0; i < expectedTotal; i++) {
      expect(receivedSeqs[i]).toBe(i + 1);
    }
  });

  it('3. Disconnects slow consumer with 4008 BACKPRESSURE_DISCONNECT without affecting healthy subscribers', async () => {
    const wf = runtime.createWorkflow({
      principalId: 'tester',
      goal: 'Backpressure isolation',
      maxDepth: 2,
      maxTokens: 500_000,
      ttlMs: 60_000
    }).data;

    let slowCloseCode: number | null = null;
    const healthySeqs: number[] = [];

    // Slow consumer: never resolves send() after first message
    eventBus.subscribe(
      { workflowId: wf.id, afterSeq: 0, maxQueueSize: 32, yieldBetweenPages: false },
      {
        send() {
          return new Promise<void>(() => {
            // intentionally stalled forever
          });
        },
        close(code) {
          slowCloseCode = code;
        }
      }
    );

    // Healthy fast consumer
    const fastSub = eventBus.subscribe(
      { workflowId: wf.id, afterSeq: 0, maxQueueSize: 256, yieldBetweenPages: false },
      {
        send(ev) {
          healthySeqs.push(ev.seq);
        },
        close() {
          throw new Error('Healthy consumer should not be disconnected');
        }
      }
    );

    // Allow initial replay of workflow.created (seq=1) to transition both subscribers
    await new Promise((r) => setTimeout(r, 30));

    // Burst 100 live events directly through store + bus
    for (let i = 0; i < 100; i++) {
      const ev = store.appendEvent({
        workflowId: wf.id,
        type: 'agent.message.delta',
        payload: { text: `chunk-${i}` }
      });
      eventBus.publish(ev);
    }

    await waitUntil(() => slowCloseCode === WS_CLOSE_BACKPRESSURE && healthySeqs.length === 101);
    expect(slowCloseCode).toBe(WS_CLOSE_BACKPRESSURE);
    expect(healthySeqs.length).toBe(101);
    expect(eventBus.getSubscriberCount(wf.id)).toBe(1);
    fastSub.unsubscribe();
  });

  it('4. Cascades parent abort to child tasks, reconciles crashed runs on restart, and rejects stale Fencing Tokens', async () => {
    const wf = runtime.createWorkflow({
      principalId: 'tester',
      goal: 'Cascade cancel & crash reconciliation',
      maxDepth: 3,
      maxTokens: 100_000,
      ttlMs: 60_000
    }).data;

    const parent = await runtime.createAndDispatchTask({
      principalId: 'tester',
      workflowId: wf.id,
      agentType: 'fake',
      prompt: 'Parent task',
      selector: {},
      dependsOn: [],
      adapterConfig: { scenario: 'hang_until_cancel' }
    });

    const child = await runtime.createAndDispatchTask({
      principalId: 'tester',
      workflowId: wf.id,
      parentTaskId: parent.data.task.id,
      agentType: 'fake',
      prompt: 'Child task',
      selector: {},
      dependsOn: [],
      adapterConfig: { scenario: 'hang_until_cancel' }
    });

    // Abort parent via durable mailbox -> must cascade to child and clean up active handles
    await runtime.sendMailboxMessage({
      principalId: 'tester',
      taskId: parent.data.task.id,
      kind: 'abort',
      payload: { reason: 'User aborted parent' }
    });

    expect(store.getTask(parent.data.task.id)?.state).toBe('CANCELLED');
    expect(store.getTask(child.data.task.id)?.state).toBe('CANCELLED');
    expect(fakeAdapter.getActiveRunCount()).toBe(0);

    // Simulate a process crash while a run is RUNNING
    const crashTask = await runtime.createAndDispatchTask({
      principalId: 'tester',
      workflowId: wf.id,
      agentType: 'fake',
      prompt: 'Will be orphaned by simulated crash',
      selector: {},
      dependsOn: [],
      adapterConfig: { scenario: 'hang_until_cancel' }
    });
    const staleRun = crashTask.data.run!;
    expect(staleRun.state).toBe('RUNNING');

    // Shut down old runtime & reopen fresh CoordinationStore on same SQLite file
    await transport.shutdown();
    store.close();

    store = new CoordinationStore(dbPath);
    eventBus = new GaplessEventBus(store);
    transport = new LocalNodeTransport();
    fakeAdapter = new FakeAdapter();
    transport.registerAdapter(fakeAdapter);
    runtime = new CoordinatorRuntime(store, eventBus, transport);

    const reconciled = runtime.startupReconcile();
    expect(reconciled).toContain(staleRun.id);
    expect(store.getRun(staleRun.id)?.state).toBe('INTERRUPTED');
    expect(store.getTask(crashTask.data.task.id)?.state).toBe('INTERRUPTED');

    // Verify stale Fencing Token cannot overwrite state
    const staleUpdate = store.immediateTx(() =>
      store.transitionRunStateInTx({
        runId: staleRun.id,
        fencingToken: staleRun.fencing_token,
        nextRunState: 'SUCCEEDED',
        nextTaskState: 'SUCCEEDED',
        eventType: 'run.completed'
      })
    );
    expect(staleUpdate).toBeNull();
    expect(store.getRun(staleRun.id)?.state).toBe('INTERRUPTED');
  });

  it('5. Trips loop & budget circuit breakers, coalesces followUp mailbox messages, and enforces single-consume approvals', async () => {
    // 5a. Loop circuit breaker
    const wfLoop = runtime.createWorkflow({
      principalId: 'tester',
      goal: 'Loop breaker test',
      maxDepth: 2,
      maxTokens: 100_000,
      ttlMs: 60_000
    }).data;

    const loopTask = await runtime.createAndDispatchTask({
      principalId: 'tester',
      workflowId: wfLoop.id,
      agentType: 'fake',
      prompt: 'Trigger error loop',
      selector: {},
      dependsOn: [],
      adapterConfig: { scenario: 'error_loop', iterations: 20, delayMs: 5 }
    });

    await waitUntil(() => store.getTask(loopTask.data.task.id)?.state === 'CIRCUIT_OPEN');
    expect(store.getTask(loopTask.data.task.id)?.consecutive_errs).toBe(3);

    // 5b. Budget circuit breaker
    const wfBudget = runtime.createWorkflow({
      principalId: 'tester',
      goal: 'Budget breaker test',
      maxDepth: 2,
      maxTokens: 8_000,
      ttlMs: 60_000
    }).data;

    const burstTask = await runtime.createAndDispatchTask({
      principalId: 'tester',
      workflowId: wfBudget.id,
      agentType: 'fake',
      prompt: 'Burn tokens',
      selector: {},
      dependsOn: [],
      adapterConfig: { scenario: 'token_burst', chunkTokens: 5_000, chunks: 10, delayMs: 5 }
    });

    await waitUntil(() => store.getWorkflow(wfBudget.id)?.state === 'HALTED');
    expect(store.getTask(burstTask.data.task.id)?.state).toBe('CIRCUIT_OPEN');

    // 5c. FollowUp mailbox coalescing
    const msg1 = await runtime.sendMailboxMessage({
      principalId: 'tester',
      taskId: loopTask.data.task.id,
      kind: 'followUp',
      coalesceKey: 'lint-hints',
      payload: { note: 'fix import order' }
    });
    const msg2 = await runtime.sendMailboxMessage({
      principalId: 'tester',
      taskId: loopTask.data.task.id,
      kind: 'followUp',
      coalesceKey: 'lint-hints',
      payload: { note: 'remove unused var' }
    });
    expect(msg1.data.coalesced).toBe(false);
    expect(msg2.data.coalesced).toBe(true);
    expect(msg2.data.message.id).toBe(msg1.data.message.id);

    // 5d. Single-consume approval flow
    const wfApr = runtime.createWorkflow({
      principalId: 'tester',
      goal: 'Approval single-consume',
      maxDepth: 2,
      maxTokens: 50_000,
      ttlMs: 60_000
    }).data;

    const aprTask = await runtime.createAndDispatchTask({
      principalId: 'tester',
      workflowId: wfApr.id,
      agentType: 'fake',
      prompt: 'Needs approval',
      selector: {},
      dependsOn: [],
      adapterConfig: { scenario: 'approval_required', approvalId: 'apr-fixed-01' }
    });

    await waitUntil(() => store.getTask(aprTask.data.task.id)?.state === 'WAITING_APPROVAL');

    const firstDecision = await runtime.resolveApproval({
      principalId: 'tester',
      requestId: 'apr-req-1',
      approvalId: 'apr-fixed-01',
      decision: 'APPROVED'
    });
    expect(firstDecision.data.state).toBe('APPROVED');

    // Second decision with a different requestId MUST fail with 409 APPROVAL_ALREADY_DECIDED
    await expect(
      runtime.resolveApproval({
        principalId: 'tester',
        requestId: 'apr-req-2',
        approvalId: 'apr-fixed-01',
        decision: 'DENIED'
      })
    ).rejects.toMatchObject({ statusCode: 409, code: 'APPROVAL_ALREADY_DECIDED' });

    await waitUntil(() => store.getTask(aprTask.data.task.id)?.state === 'SUCCEEDED');
  });
});
