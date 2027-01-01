import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeAdapter } from '../src/adapters/fake-adapter.js';
import { GaplessEventBus } from '../src/events/event-bus.js';
import { CoordinatorRuntime, LocalNodeTransport } from '../src/runtime/coordinator.js';
import { applyPatchToWorktree, exportWorktreePatch } from '../src/runtime/patch-sync.js';
import { NodeScheduler } from '../src/runtime/scheduler.js';
import { WorkspaceManager } from '../src/runtime/workspace-manager.js';
import { buildApp } from '../src/server/app.js';
import { CoordinationStore } from '../src/store/database.js';
import {
  CompositeNodeTransport,
  RemoteWsNodeTransport
} from '../src/transport/remote-ws-transport.js';
import { WorkerDaemon } from '../src/worker/daemon.js';

function waitUntil(predicate: () => boolean, timeoutMs = 8000, intervalMs = 20): Promise<void> {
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

function initTempGitRepo(dir: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: dir });
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'service.ts'), 'export const mode = "v0.1";\n', 'utf8');
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
}

describe('v0.2 Cross-Device Coordination (Reverse-WS Workers, Scheduler, Heartbeat Eviction & Patch Sync)', () => {
  let tmpDir: string;
  let dbPath: string;
  let store: CoordinationStore;
  let eventBus: GaplessEventBus;
  let localTransport: LocalNodeTransport;
  let remoteTransport: RemoteWsNodeTransport;
  let transport: CompositeNodeTransport;
  let scheduler: NodeScheduler;
  let runtime: CoordinatorRuntime;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-v02-'));
    dbPath = path.join(tmpDir, 'test.db');
    store = new CoordinationStore(dbPath);
    eventBus = new GaplessEventBus(store);

    localTransport = new LocalNodeTransport();
    localTransport.registerAdapter(new FakeAdapter());
    remoteTransport = new RemoteWsNodeTransport(store, eventBus);
    transport = new CompositeNodeTransport(localTransport, remoteTransport);
    scheduler = new NodeScheduler(store, eventBus, { heartbeatTimeoutMs: 500 });
    runtime = new CoordinatorRuntime(store, eventBus, transport, { scheduler });
  });

  afterEach(async () => {
    scheduler.stopHeartbeatMonitor();
    await transport.shutdown();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('routes tasks across reverse-WS remote Windows & Mac workers, handles remote approvals, and reconciles offline node runs', async () => {
    const apiToken = 'v02-secret-token';
    const app = await buildApp(runtime, { apiToken, remoteTransport });
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const wsUrl = `${address.replace('http://', 'ws://')}/v1/nodes/connect`;

    // Connect two simulated remote devices: win-desktop (GPU) and mac-laptop (arm64)
    const winWorker = new WorkerDaemon({
      controlPlaneUrl: wsUrl,
      nodeId: 'win-desktop',
      apiToken,
      maxSlots: 4,
      heartbeatIntervalMs: 1000,
      labels: { os: 'win32', gpu: true }
    });
    const macWorker = new WorkerDaemon({
      controlPlaneUrl: wsUrl,
      nodeId: 'mac-laptop',
      apiToken,
      maxSlots: 4,
      heartbeatIntervalMs: 1000,
      labels: { os: 'darwin', arch: 'arm64' }
    });

    await Promise.all([winWorker.start(), macWorker.start()]);

    try {
      const nodesRes = await app.inject({
        method: 'GET',
        url: '/v1/nodes',
        headers: { authorization: `Bearer ${apiToken}` }
      });
      expect(nodesRes.statusCode).toBe(200);
      const nodeIds = nodesRes.json().map((n: { id: string }) => n.id);
      expect(nodeIds).toContain('local-worker');
      expect(nodeIds).toContain('win-desktop');
      expect(nodeIds).toContain('mac-laptop');

      const wf = runtime.createWorkflow({
        principalId: 'operator',
        goal: 'Cross-device Windows + Mac collaboration',
        maxDepth: 3,
        maxTokens: 100_000,
        ttlMs: 120_000
      }).data;

      // 1. Dispatch a GPU task targeting Windows -> must schedule onto `win-desktop`
      const winTask = await runtime.createAndDispatchTask({
        principalId: 'operator',
        workflowId: wf.id,
        agentType: 'fake',
        prompt: 'Run Windows build',
        selector: { os: 'win32', gpu: true },
        dependsOn: [],
        adapterConfig: { scenario: 'normal', delayMs: 10 }
      });
      expect(winTask.data.run?.node_id).toBe('win-desktop');
      await waitUntil(() => store.getTask(winTask.data.task.id)?.state === 'SUCCEEDED');

      // 2. Dispatch an approval-gated task targeting macOS -> must schedule onto `mac-laptop`
      const macTask = await runtime.createAndDispatchTask({
        principalId: 'operator',
        workflowId: wf.id,
        agentType: 'fake',
        prompt: 'Run macOS signed release',
        selector: { os: 'darwin', arch: 'arm64' },
        dependsOn: [],
        adapterConfig: { scenario: 'approval_required', approvalId: 'apr-mac-01' }
      });
      expect(macTask.data.run?.node_id).toBe('mac-laptop');
      await waitUntil(() => store.getTask(macTask.data.task.id)?.state === 'WAITING_APPROVAL');

      // Approve from Control Plane -> delivered over reverse-WS to mac-laptop -> completes
      await runtime.resolveApproval({
        principalId: 'operator',
        requestId: 'apr-mac-req-1',
        approvalId: 'apr-mac-01',
        decision: 'APPROVED'
      });
      await waitUntil(() => store.getTask(macTask.data.task.id)?.state === 'SUCCEEDED');

      // 3. Simulate sudden disconnect of win-desktop while running a long task -> reconciled to INTERRUPTED
      const hangTask = await runtime.createAndDispatchTask({
        principalId: 'operator',
        workflowId: wf.id,
        agentType: 'fake',
        prompt: 'Long running Windows task',
        selector: { nodeId: 'win-desktop' },
        dependsOn: [],
        adapterConfig: { scenario: 'hang_until_cancel' }
      });
      const hangRun = hangTask.data.run!;
      expect(hangRun.node_id).toBe('win-desktop');

      await winWorker.stop();
      await waitUntil(() => store.getNode('win-desktop')?.status === 'OFFLINE');
      expect(store.getRun(hangRun.id)?.state).toBe('INTERRUPTED');
      expect(store.getRun(hangRun.id)?.error_code).toBe('NODE_OFFLINE_RECONCILED');
    } finally {
      await winWorker.stop();
      await macWorker.stop();
      await app.close();
    }
  });

  it('syncs code changes across shared-nothing devices via SHA-256 verified Git patches and Merge Gate', async () => {
    const repoA = path.join(tmpDir, 'worker-win-repo');
    const repoB = path.join(tmpDir, 'control-plane-repo');
    fs.mkdirSync(repoA, { recursive: true });
    initTempGitRepo(repoA);
    execFileSync('git', ['clone', repoA, repoB]);

    const wmA = new WorkspaceManager(undefined, { worktreeBaseDir: path.join(tmpDir, 'wt-a') });
    const wmB = new WorkspaceManager(store, { worktreeBaseDir: path.join(tmpDir, 'wt-b') });

    // Worker A edits existing file & adds a brand-new file in its local worktree
    const wtA = await wmA.createWorktree({ repoPath: repoA, runId: 'run-win-01' });
    fs.writeFileSync(path.join(wtA.worktreePath, 'src', 'service.ts'), 'export const mode = "v0.2";\n', 'utf8');
    fs.writeFileSync(path.join(wtA.worktreePath, 'src', 'remote-feature.ts'), 'export const remote = true;\n', 'utf8');

    const bundle = await exportWorktreePatch(wtA.worktreePath, wtA.baseCommit);
    expect(bundle.changedFiles).toContain('src/service.ts');
    expect(bundle.changedFiles).toContain('src/remote-feature.ts');

    // Control Plane creates a fresh worktree on Repo B and rejects tampered SHA-256
    const wtB = await wmB.createWorktree({ repoPath: repoB, runId: 'run-merge-01' });
    await expect(
      applyPatchToWorktree({
        worktreePath: wtB.worktreePath,
        patch: bundle.patch,
        expectedSha256: 'deadbeef'
      })
    ).rejects.toMatchObject({ statusCode: 400, code: 'PATCH_CHECKSUM_MISMATCH' });

    // Applying with verified SHA-256 succeeds and passes Merge Gate into Repo B main branch
    const applied = await applyPatchToWorktree({
      worktreePath: wtB.worktreePath,
      patch: bundle.patch,
      expectedSha256: bundle.sha256
    });
    expect(applied.applied).toBe(true);

    const merged = await wmB.mergeWithGate({
      repoPath: repoB,
      worktreePath: wtB.worktreePath,
      branchName: wtB.branchName,
      baseCommit: wtB.baseCommit
    });
    expect(merged.merged).toBe(true);
    expect(fs.readFileSync(path.join(repoB, 'src', 'service.ts'), 'utf8')).toContain('v0.2');
    expect(fs.readFileSync(path.join(repoB, 'src', 'remote-feature.ts'), 'utf8')).toContain('remote = true');

    await wmA.cleanupWorktree(repoA, wtA.worktreePath, wtA.branchName);
    await wmB.cleanupWorktree(repoB, wtB.worktreePath, wtB.branchName);
  });
});
