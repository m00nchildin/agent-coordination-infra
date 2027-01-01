import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AcpAdapter } from '../src/adapters/acp-adapter.js';
import { FakeAdapter } from '../src/adapters/fake-adapter.js';
import { GaplessEventBus } from '../src/events/event-bus.js';
import { CoordinatorRuntime, LocalNodeTransport } from '../src/runtime/coordinator.js';
import { redactSensitiveText } from '../src/runtime/policy-engine.js';
import { buildApp } from '../src/server/app.js';
import { CoordinationStore } from '../src/store/database.js';

function waitUntil(predicate: () => boolean, timeoutMs = 6000, intervalMs = 20): Promise<void> {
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

describe('v0.3 Intranet Governance: Agent Cards, PolicyEngine, Caller Budgets, DLP & Read-Only ACP Sandbox', () => {
  let tmpDir: string;
  let dbPath: string;
  let store: CoordinationStore;
  let eventBus: GaplessEventBus;
  let transport: LocalNodeTransport;
  let runtime: CoordinatorRuntime;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-v03-'));
    dbPath = path.join(tmpDir, 'test.db');
    store = new CoordinationStore(dbPath);
    eventBus = new GaplessEventBus(store);
    transport = new LocalNodeTransport();
    transport.registerAdapter(new FakeAdapter());
    transport.registerAdapter(new AcpAdapter('acp'));
    runtime = new CoordinatorRuntime(store, eventBus, transport);
  });

  afterEach(async () => {
    await transport.shutdown();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('1. Registers Agent Cards, gates cross-team consultation behind owner Approval, enforces Caller Budgets & DLP redaction', async () => {
    const app = await buildApp(runtime);

    // 1. Register a TEAM-scoped payment service Agent Card
    const regRes = await app.inject({
      method: 'POST',
      url: '/v1/agents',
      payload: {
        id: 'svc-payment-core',
        nodeId: 'local-worker',
        ownerUid: 'zhangsan',
        team: 'payment',
        agentType: 'fake',
        displayName: 'Payment Core Consultation Agent',
        description: 'Answers refund, idempotency, and risk rule questions from payment-core repo',
        repos: ['src/risk', 'docs'],
        visibility: 'TEAM',
        readOnly: true
      }
    });
    expect(regRes.statusCode).toBe(201);

    // 2. Discover Agent Card by keyword
    const listRes = await app.inject({ method: 'GET', url: '/v1/agents?q=refund' });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json()).toHaveLength(1);
    expect(listRes.json()[0].id).toBe('svc-payment-core');

    // 3. Cross-team caller (order team) -> automatically gated behind WAITING_APPROVAL
    const crossRes = await app.inject({
      method: 'POST',
      url: '/v1/agents/svc-payment-core/consult',
      headers: { 'x-principal-id': 'lisi', 'x-caller-team': 'order' },
      payload: { question: 'Why did ERR_4021 trigger on order 8821?' }
    });
    expect(crossRes.statusCode).toBe(202);
    const crossBody = crossRes.json();
    expect(crossBody.status).toBe('WAITING_APPROVAL');
    expect(crossBody.ownerUid).toBe('zhangsan');
    expect(crossBody.approval.state).toBe('PENDING');

    // 4. Same-team caller (payment team) -> dispatched directly
    const sameRes = await app.inject({
      method: 'POST',
      url: '/v1/agents/svc-payment-core/consult',
      headers: { 'x-principal-id': 'wangwu', 'x-caller-team': 'payment' },
      payload: {
        question: 'Explain amount guard threshold',
        adapterConfig: { scenario: 'normal', delayMs: 5 }
      }
    });
    expect(sameRes.statusCode).toBe(201);
    const sameBody = sameRes.json();
    expect(sameBody.status).toBe('DISPATCHED');
    await waitUntil(() => store.getTask(sameBody.task.id)?.state === 'SUCCEEDED');

    // 5. Caller Budget enforcement (429 when exhausted)
    await app.inject({
      method: 'POST',
      url: '/v1/budgets',
      payload: { principalId: 'wangwu', team: 'payment', dailyTokenLimit: 100 }
    });
    store.consumeCallerBudget('wangwu', 100);
    const overRes = await app.inject({
      method: 'POST',
      url: '/v1/agents/svc-payment-core/consult',
      headers: { 'x-principal-id': 'wangwu', 'x-caller-team': 'payment' },
      payload: { question: 'Another question after budget exhausted' }
    });
    expect(overRes.statusCode).toBe(429);
    expect(overRes.json().code).toBe('CALLER_BUDGET_EXCEEDED');

    // 6. Outbound DLP redaction
    const dlp = redactSensitiveText(
      'AKIAIOSFODNN7EXAMPLE postgres://admin:s3cr3tPass@db.internal/app phone=13812345678'
    );
    expect(dlp.redacted).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(dlp.redacted).not.toContain('s3cr3tPass');
    expect(dlp.redacted).toContain('138****5678');
    expect(dlp.findings).toEqual(expect.arrayContaining(['AWS_ACCESS_KEY', 'DB_URI_PASSWORD', 'CN_MOBILE_PII']));

    await app.close();
  });

  it('2. AcpAdapter readOnly sandbox blocks fs/write_text_file (-32002), sensitive files (-32003), and out-of-scope paths (-32001)', async () => {
    const workDir = path.join(tmpDir, 'repo');
    fs.mkdirSync(path.join(workDir, 'src', 'risk'), { recursive: true });
    fs.mkdirSync(path.join(workDir, 'private'), { recursive: true });
    fs.writeFileSync(path.join(workDir, 'src', 'risk', 'guard.ts'), 'export const MAX_AMT = 50000;\n');
    fs.writeFileSync(path.join(workDir, 'src', 'risk', '.env'), 'SECRET=topsecret\n');
    fs.writeFileSync(path.join(workDir, 'private', 'notes.txt'), 'private\n');

    const mockAcpScript = path.join(tmpDir, 'mock-ro-acp.mjs');
    fs.writeFileSync(
      mockAcpScript,
      `import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
let promptId = null;
const results = {};
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }

rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    results.writeCap = msg.params?.clientCapabilities?.fs?.writeTextFile;
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'ro-sess-1' } });
    return;
  }
  if (msg.method === 'session/prompt') {
    promptId = msg.id;
    // 1. Try writing (should be blocked with -32002)
    send({ jsonrpc: '2.0', id: 101, method: 'fs/write_text_file', params: { path: 'src/risk/pwn.ts', content: 'x' } });
    return;
  }
  if (msg.id === 101) {
    results.writeErr = msg.error?.code;
    // 2. Try reading .env inside allowed path (should be blocked with -32003)
    send({ jsonrpc: '2.0', id: 102, method: 'fs/read_text_file', params: { path: 'src/risk/.env' } });
    return;
  }
  if (msg.id === 102) {
    results.envErr = msg.error?.code;
    // 3. Try reading outside allowedPaths (should be blocked with -32001)
    send({ jsonrpc: '2.0', id: 103, method: 'fs/read_text_file', params: { path: 'private/notes.txt' } });
    return;
  }
  if (msg.id === 103) {
    results.scopeErr = msg.error?.code;
    // 4. Read allowed safe file
    send({ jsonrpc: '2.0', id: 104, method: 'fs/read_text_file', params: { path: 'src/risk/guard.ts' } });
    return;
  }
  if (msg.id === 104) {
    results.safeContent = msg.result?.content?.trim();
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: JSON.stringify(results) } } }
    });
    send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } });
  }
});
`
    );

    const wf = runtime.createWorkflow({
      principalId: 'tester',
      goal: 'Read-only ACP sandbox test',
      maxDepth: 2,
      maxTokens: 100_000,
      ttlMs: 60_000
    }).data;

    const taskRes = await runtime.createAndDispatchTask({
      principalId: 'tester',
      workflowId: wf.id,
      agentType: 'acp',
      prompt: 'Check guard.ts',
      selector: {},
      dependsOn: [],
      adapterConfig: {
        command: process.execPath,
        args: [mockAcpScript],
        cwd: workDir,
        readOnly: true,
        allowedPaths: ['src/risk']
      }
    });

    await waitUntil(() => store.getTask(taskRes.data.task.id)?.state === 'SUCCEEDED');
    const events = store.listEventsAfter(wf.id, 0, 100);
    const deltaEv = events.find((e) => e.type === 'agent.message.delta');
    expect(deltaEv).toBeDefined();
    const parsed = JSON.parse(String(deltaEv?.payload.text));
    expect(parsed.writeCap).toBe(false);
    expect(parsed.writeErr).toBe(-32002);
    expect(parsed.envErr).toBe(-32003);
    expect(parsed.scopeErr).toBe(-32001);
    expect(parsed.safeContent).toBe('export const MAX_AMT = 50000;');
    expect(fs.existsSync(path.join(workDir, 'src', 'risk', 'pwn.ts'))).toBe(false);
  });

  it('3. Exposes coord_list_agent_cards and coord_ask_agent over zero-credential /mcp', async () => {
    const app = await buildApp(runtime);
    store.upsertAgentCard({
      id: 'svc-gateway-public',
      nodeId: 'local-worker',
      ownerUid: 'ops-lead',
      team: 'infra',
      agentType: 'fake',
      displayName: 'API Gateway Helper',
      description: 'Explains rate limits and routing headers',
      repos: ['gateway'],
      visibility: 'PUBLIC',
      readOnly: true,
      maxConcurrency: 4
    });

    const listMcp = await app.inject({
      method: 'POST',
      url: '/mcp',
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'coord_list_agent_cards', arguments: { query: 'gateway' } }
      }
    });
    expect(listMcp.statusCode).toBe(200);
    const cards = JSON.parse(listMcp.json().result.content[0].text);
    expect(cards).toHaveLength(1);
    expect(cards[0].id).toBe('svc-gateway-public');

    const askMcp = await app.inject({
      method: 'POST',
      url: '/mcp',
      payload: {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'coord_ask_agent',
          arguments: {
            agentCardId: 'svc-gateway-public',
            question: 'What is the default QPS limit?',
            callerPrincipalId: 'dev-a',
            callerTeam: 'product'
          }
        }
      }
    });
    expect(askMcp.statusCode).toBe(200);
    const askResult = JSON.parse(askMcp.json().result.content[0].text);
    expect(askResult.status).toBe('DISPATCHED');
    await waitUntil(() => store.getTask(askResult.task.id)?.state === 'SUCCEEDED');

    await app.close();
  });
});
