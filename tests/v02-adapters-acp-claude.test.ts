import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AcpAdapter } from '../src/adapters/acp-adapter.js';
import { ClaudeCodeAdapter } from '../src/adapters/claude-code-adapter.js';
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

const MOCK_ACP_AGENT = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });

let sessionId = 'acp-sess-001';
let promptRpcId = null;
let traversalBlocked = false;
let wroteFile = false;

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);

  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'mock-acp-agent', version: '1.0.0' },
        agentCapabilities: { loadSession: true }
      }
    });
    return;
  }

  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId } });
    return;
  }

  if (msg.method === 'session/load') {
    sessionId = msg.params.sessionId;
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId } });
    return;
  }

  if (msg.method === 'session/prompt') {
    promptRpcId = msg.id;
    // 1. Stream agent_message_chunk
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'ACP analyzing workspace...' },
          tokens: 35
        }
      }
    });
    // 2. Attempt path traversal via fs/read_text_file (must be rejected with -32001)
    send({
      jsonrpc: '2.0',
      id: 'fs-traversal-1',
      method: 'fs/read_text_file',
      params: { sessionId, path: '../../etc/passwd' }
    });
    return;
  }

  if (msg.id === 'fs-traversal-1') {
    traversalBlocked = Boolean(msg.error && msg.error.code === -32001);
    // 3. Write a safe file inside workspace
    send({
      jsonrpc: '2.0',
      id: 'fs-write-1',
      method: 'fs/write_text_file',
      params: { sessionId, path: 'out/hello.txt', content: 'written via ACP' }
    });
    return;
  }

  if (msg.id === 'fs-write-1') {
    wroteFile = !msg.error;
    // 4. Emit tool_call & request permission
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: { sessionUpdate: 'tool_call', toolCallId: 'tc-deploy-1', title: 'Run deploy script' }
      }
    });
    send({
      jsonrpc: '2.0',
      id: 'perm-1',
      method: 'session/request_permission',
      params: {
        sessionId,
        toolCall: { toolCallId: 'acp-perm-01', title: 'Execute database migration' },
        options: [
          { optionId: 'opt-allow', kind: 'allow_once', name: 'Allow once' },
          { optionId: 'opt-deny', kind: 'reject_once', name: 'Reject' }
        ]
      }
    });
    return;
  }

  if (msg.id === 'perm-1') {
    const selected = msg.result?.outcome?.optionId;
    if (selected === 'opt-allow' && traversalBlocked && wroteFile) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tc-deploy-1',
            status: 'completed',
            tokens: 25
          }
        }
      });
      send({
        jsonrpc: '2.0',
        id: promptRpcId,
        result: { stopReason: 'end_turn', tokens: 15 }
      });
    } else {
      send({
        jsonrpc: '2.0',
        id: promptRpcId,
        result: { stopReason: 'cancelled' }
      });
    }
  }
});
`;

const MOCK_CLAUDE_SCRIPT = `
const failMode = process.env.MOCK_CLAUDE_FAIL === '1';
function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}
emit({ type: 'system', subtype: 'init', session_id: 'claude-sess-999' });
emit({
  type: 'assistant',
  message: {
    content: [
      { type: 'text', text: 'Inspecting codebase...' },
      { type: 'tool_use', id: 'tu-1', name: 'Read', input: { file_path: 'src/index.ts' } }
    ]
  }
});
emit({
  type: 'user',
  message: {
    content: [{ type: 'tool_result', tool_use_id: 'tu-1', is_error: false, content: 'ok' }]
  }
});
setTimeout(() => {
  if (failMode) {
    emit({ type: 'result', subtype: 'success', is_error: true, result: 'API rate limit reached' });
  } else {
    emit({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'Refactor finished cleanly',
      usage: { input_tokens: 100, output_tokens: 50 }
    });
  }
}, 25);
`;

describe('v0.2 Extended Adapters: Universal ACP Adapter & ClaudeCodeAdapter', () => {
  let tmpDir: string;
  let workspaceDir: string;
  let dbPath: string;
  let mockAcpPath: string;
  let mockClaudePath: string;
  let store: CoordinationStore;
  let eventBus: GaplessEventBus;
  let transport: LocalNodeTransport;
  let acpAdapter: AcpAdapter;
  let claudeAdapter: ClaudeCodeAdapter;
  let runtime: CoordinatorRuntime;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-acp-'));
    workspaceDir = path.join(tmpDir, 'workspace');
    fs.mkdirSync(workspaceDir, { recursive: true });
    dbPath = path.join(tmpDir, 'test.db');

    mockAcpPath = path.join(tmpDir, 'mock-acp.cjs');
    mockClaudePath = path.join(tmpDir, 'mock-claude.cjs');
    fs.writeFileSync(mockAcpPath, MOCK_ACP_AGENT, 'utf8');
    fs.writeFileSync(mockClaudePath, MOCK_CLAUDE_SCRIPT, 'utf8');

    store = new CoordinationStore(dbPath);
    eventBus = new GaplessEventBus(store);
    transport = new LocalNodeTransport();
    acpAdapter = new AcpAdapter();
    claudeAdapter = new ClaudeCodeAdapter();
    transport.registerAdapter(acpAdapter);
    transport.registerAdapter(claudeAdapter);
    runtime = new CoordinatorRuntime(store, eventBus, transport);
  });

  afterEach(async () => {
    await transport.shutdown();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('executes full ACP JSON-RPC lifecycle with workspace-jailed fs callbacks, path traversal rejection, and permission approval', async () => {
    const wf = runtime.createWorkflow({
      principalId: 'tester',
      goal: 'Universal ACP protocol verification',
      maxDepth: 2,
      maxTokens: 100_000,
      ttlMs: 60_000
    }).data;

    const created = await runtime.createAndDispatchTask({
      principalId: 'tester',
      workflowId: wf.id,
      agentType: 'acp',
      prompt: 'Write output file and run migration',
      selector: {},
      dependsOn: [],
      adapterConfig: {
        command: process.execPath,
        args: [mockAcpPath],
        worktreePath: workspaceDir,
        mcpServers: [{ name: 'coord-mcp', url: 'http://127.0.0.1:4600/mcp' }]
      }
    });

    await waitUntil(() => store.getTask(created.data.task.id)?.state === 'WAITING_APPROVAL');
    const run = store.getRun(created.data.run!.id)!;
    expect(run.provider_session_id).toBe('acp-sess-001');

    // Approve ACP `session/request_permission` -> selects `opt-allow` -> completes turn
    await runtime.resolveApproval({
      principalId: 'tester',
      requestId: 'acp-approve-1',
      approvalId: 'acp-perm-01',
      decision: 'APPROVED'
    });

    await waitUntil(() => store.getTask(created.data.task.id)?.state === 'SUCCEEDED');
    expect(acpAdapter.getActiveRunCount()).toBe(0);

    // Verify safe workspace file was written via ACP `fs/write_text_file`
    expect(fs.readFileSync(path.join(workspaceDir, 'out', 'hello.txt'), 'utf8')).toBe('written via ACP');
  });

  it('runs ClaudeCodeAdapter stream-json mode, captures session_id, and respects result.is_error', async () => {
    const wf = runtime.createWorkflow({
      principalId: 'tester',
      goal: 'Claude Code stream-json verification',
      maxDepth: 2,
      maxTokens: 100_000,
      ttlMs: 60_000
    }).data;

    const okTask = await runtime.createAndDispatchTask({
      principalId: 'tester',
      workflowId: wf.id,
      agentType: 'claude-code',
      prompt: 'Refactor module',
      selector: {},
      dependsOn: [],
      adapterConfig: {
        command: process.execPath,
        args: [mockClaudePath]
      }
    });

    await waitUntil(() => store.getTask(okTask.data.task.id)?.state === 'SUCCEEDED');
    expect(store.getTask(okTask.data.task.id)?.used_tokens).toBe(150);

    // Error result (`subtype: 'success'` with `is_error: true`) MUST transition task to FAILED
    const errTask = await runtime.createAndDispatchTask({
      principalId: 'tester',
      workflowId: wf.id,
      agentType: 'claude-code',
      prompt: 'Trigger API error',
      selector: {},
      dependsOn: [],
      adapterConfig: {
        command: process.execPath,
        args: [mockClaudePath],
        env: { MOCK_CLAUDE_FAIL: '1' }
      }
    });

    await waitUntil(() => store.getTask(errTask.data.task.id)?.state === 'FAILED');
    expect(store.getRun(errTask.data.run!.id)?.error_code).toBe('CLAUDE_RESULT_ERROR');
    expect(claudeAdapter.getActiveRunCount()).toBe(0);
  });
});
