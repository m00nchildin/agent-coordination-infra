import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CodexAdapter } from '../src/adapters/codex-adapter.js';
import { PiAdapter } from '../src/adapters/pi-adapter.js';
import { GaplessEventBus } from '../src/events/event-bus.js';
import { CoordinatorRuntime, LocalNodeTransport } from '../src/runtime/coordinator.js';
import { CoordinationStore } from '../src/store/database.js';

function waitUntil(predicate: () => boolean, timeoutMs = 10_000, intervalMs = 20): Promise<void> {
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

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    if (process.platform === 'linux') {
      try {
        const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
        const stateChar = stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3);
        if (stateChar === 'Z') return false;
      } catch {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

const MOCK_CODEX_SCRIPT = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
let threadId = 'thr-mock-001';
let steers = [];

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);

  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'mock-codex' } } });
    return;
  }
  if (msg.method === 'thread/start') {
    send({ jsonrpc: '2.0', id: msg.id, result: { threadId } });
    return;
  }
  if (msg.method === 'thread/resume') {
    threadId = msg.params.threadId;
    send({ jsonrpc: '2.0', id: msg.id, result: { threadId } });
    return;
  }
  if (msg.method === 'turn/start') {
    send({ jsonrpc: '2.0', id: msg.id, result: { turnId: 'turn-001' } });
    send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { delta: 'Codex analyzing...', tokens: 40 } });
    send({
      jsonrpc: '2.0',
      id: 'srv-apr-1',
      method: 'item/commandExecution/requestApproval',
      params: { approvalId: 'codex-apr-1', actionSummary: 'Run prisma migrate deploy' }
    });
    return;
  }
  if (msg.method === 'turn/steer') {
    steers.push(msg.params.message);
    send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { delta: 'Steer received', tokens: 10 } });
    return;
  }
  if (msg.id === 'srv-apr-1' && msg.result) {
    if (msg.result.decision === 'accept') {
      send({ jsonrpc: '2.0', method: 'item/completed', params: { tool: 'bash', ok: true, tokens: 30 } });
      send({
        jsonrpc: '2.0',
        method: 'turn/completed',
        params: { summary: 'Codex finished with ' + steers.length + ' steer(s)', tokens: 20 }
      });
    } else {
      send({ jsonrpc: '2.0', method: 'turn/cancelled', params: { reason: 'Denied' } });
    }
    return;
  }
});
`;

const MOCK_PI_SCRIPT = `
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

rl.on('line', (line) => {
  if (!line.trim()) return;
  const cmd = JSON.parse(line);

  if (cmd.type === 'prompt') {
    if (cmd.message === 'HANG_WITH_CHILD') {
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      if (process.env.CHILD_PID_FILE) {
        fs.writeFileSync(process.env.CHILD_PID_FILE, String(child.pid));
      }
      emit({ type: 'message_update', delta: 'Spawned grandchild ' + child.pid, tokens: 10 });
      return;
    }
    emit({ type: 'message_update', delta: 'Pi working on: ' + cmd.message, tokens: 25 });
    emit({ type: 'tool_execution_start', toolName: 'edit_file', args: { file: 'a.ts' } });
    setTimeout(() => {
      emit({ type: 'tool_execution_end', toolName: 'edit_file', isError: false, tokens: 25 });
      emit({ type: 'agent_end', summary: 'Pi completed successfully', tokens: 15 });
    }, 30);
  }
});
`;

describe('Phase 2: Dual Heterogeneous Agent Adapters (CodexAdapter & PiAdapter)', () => {
  let tmpDir: string;
  let dbPath: string;
  let mockCodexPath: string;
  let mockPiPath: string;
  let store: CoordinationStore;
  let eventBus: GaplessEventBus;
  let transport: LocalNodeTransport;
  let codexAdapter: CodexAdapter;
  let piAdapter: PiAdapter;
  let runtime: CoordinatorRuntime;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-phase2-'));
    dbPath = path.join(tmpDir, 'test.db');
    mockCodexPath = path.join(tmpDir, 'mock-codex.cjs');
    mockPiPath = path.join(tmpDir, 'mock-pi.cjs');
    fs.writeFileSync(mockCodexPath, MOCK_CODEX_SCRIPT, 'utf8');
    fs.writeFileSync(mockPiPath, MOCK_PI_SCRIPT, 'utf8');

    store = new CoordinationStore(dbPath);
    eventBus = new GaplessEventBus(store);
    transport = new LocalNodeTransport();
    codexAdapter = new CodexAdapter();
    piAdapter = new PiAdapter();
    transport.registerAdapter(codexAdapter);
    transport.registerAdapter(piAdapter);
    runtime = new CoordinatorRuntime(store, eventBus, transport);
  });

  afterEach(async () => {
    await transport.shutdown();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('runs CodexAdapter bidirectional JSON-RPC with steering, approval callback, and DAG auto-progression into PiAdapter', async () => {
    const wf = runtime.createWorkflow({
      principalId: 'tester',
      goal: 'Heterogeneous Codex -> Pi DAG',
      maxDepth: 3,
      maxTokens: 100_000,
      ttlMs: 60_000
    }).data;

    const codexTask = await runtime.createAndDispatchTask({
      principalId: 'tester',
      workflowId: wf.id,
      agentType: 'codex',
      prompt: 'Implement migration',
      selector: {},
      dependsOn: [],
      adapterConfig: {
        command: process.execPath,
        args: [mockCodexPath]
      }
    });

    // Dependent Pi task should remain PENDING until Codex task SUCCEEDS
    const piTask = await runtime.createAndDispatchTask({
      principalId: 'tester',
      workflowId: wf.id,
      agentType: 'pi',
      prompt: 'Run follow-up refactor',
      selector: {},
      dependsOn: [codexTask.data.task.id],
      adapterConfig: {
        command: process.execPath,
        args: [mockPiPath]
      }
    });
    expect(piTask.data.task.state).toBe('PENDING');
    expect(piTask.data.run).toBeNull();

    // Wait for Codex server-initiated approval request
    await waitUntil(() => store.getTask(codexTask.data.task.id)?.state === 'WAITING_APPROVAL');
    const codexRun = store.getRun(codexTask.data.run!.id)!;
    expect(codexRun.provider_session_id).toBe('thr-mock-001');
    expect(codexRun.pgid).toBeGreaterThan(0);

    // Send a mid-turn steer message
    await runtime.sendMailboxMessage({
      principalId: 'tester',
      taskId: codexTask.data.task.id,
      kind: 'steer',
      payload: { hint: 'Keep migration idempotent' }
    });

    // Approve the Codex server request
    await runtime.resolveApproval({
      principalId: 'tester',
      requestId: 'apr-codex-ok',
      approvalId: 'codex-apr-1',
      decision: 'APPROVED'
    });

    // Codex completes -> automatically unlocks & dispatches Pi task -> Pi completes
    await waitUntil(() => store.getTask(codexTask.data.task.id)?.state === 'SUCCEEDED');
    await waitUntil(() => store.getTask(piTask.data.task.id)?.state === 'SUCCEEDED');

    expect(codexAdapter.getActiveRunCount()).toBe(0);
    expect(piAdapter.getActiveRunCount()).toBe(0);
  });

  it('reaps PiAdapter subprocess and its grandchild via POSIX process group (-pgid) on cancel', async () => {
    const wf = runtime.createWorkflow({
      principalId: 'tester',
      goal: 'Process group cleanup test',
      maxDepth: 2,
      maxTokens: 50_000,
      ttlMs: 60_000
    }).data;

    const pidFile = path.join(tmpDir, 'grandchild.pid');
    const created = await runtime.createAndDispatchTask({
      principalId: 'tester',
      workflowId: wf.id,
      agentType: 'pi',
      prompt: 'HANG_WITH_CHILD',
      selector: {},
      dependsOn: [],
      adapterConfig: {
        command: process.execPath,
        args: [mockPiPath],
        env: { CHILD_PID_FILE: pidFile }
      }
    });

    await waitUntil(() => fs.existsSync(pidFile));
    const grandchildPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    expect(grandchildPid).toBeGreaterThan(0);
    expect(isPidAlive(grandchildPid)).toBe(true);

    await runtime.cancelTaskCascade(created.data.task.id, 'TEST_PGID_KILL');
    expect(store.getTask(created.data.task.id)?.state).toBe('CANCELLED');
    expect(piAdapter.getActiveRunCount()).toBe(0);

    // Wait briefly for OS to reap the grandchild process in the killed process group
    await waitUntil(() => !isPidAlive(grandchildPid), 5_000);
    expect(isPidAlive(grandchildPid)).toBe(false);
  });
});
