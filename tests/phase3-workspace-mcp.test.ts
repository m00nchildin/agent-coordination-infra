import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeAdapter } from '../src/adapters/fake-adapter.js';
import { GaplessEventBus } from '../src/events/event-bus.js';
import { CoordinatorRuntime, LocalNodeTransport } from '../src/runtime/coordinator.js';
import { WorkspaceManager } from '../src/runtime/workspace-manager.js';
import { buildApp } from '../src/server/app.js';
import { CoordinationStore } from '../src/store/database.js';

function initTempGitRepo(dir: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: dir });
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'app.ts'), 'export const version = 1;\n', 'utf8');
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'initial commit'], { cwd: dir });
}

describe('Phase 3: WorkspaceManager, Resource Leases, Artifact Blackboard & Zero-Credential MCP', () => {
  let tmpDir: string;
  let repoDir: string;
  let dbPath: string;
  let store: CoordinationStore;
  let eventBus: GaplessEventBus;
  let transport: LocalNodeTransport;
  let workspaceManager: WorkspaceManager;
  let runtime: CoordinatorRuntime;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-phase3-'));
    repoDir = path.join(tmpDir, 'repo');
    fs.mkdirSync(repoDir, { recursive: true });
    initTempGitRepo(repoDir);

    dbPath = path.join(tmpDir, 'test.db');
    store = new CoordinationStore(dbPath);
    eventBus = new GaplessEventBus(store);
    transport = new LocalNodeTransport();
    transport.registerAdapter(new FakeAdapter());
    workspaceManager = new WorkspaceManager(store, {
      worktreeBaseDir: path.join(tmpDir, 'worktrees')
    });
    runtime = new CoordinatorRuntime(store, eventBus, transport, { workspaceManager });
  });

  afterEach(async () => {
    await transport.shutdown();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('enforces Git Worktree isolation, soft lease conflict blocking, whitelist verification Merge Gate, and one-click rollback', async () => {
    const wf = runtime.createWorkflow({
      principalId: 'tester',
      goal: 'Transactional workspace merge gate',
      maxDepth: 2,
      maxTokens: 50_000,
      ttlMs: 60_000
    }).data;

    const taskA = await runtime.createAndDispatchTask({
      principalId: 'tester',
      workflowId: wf.id,
      agentType: 'fake',
      prompt: 'Edit src/app.ts',
      selector: {},
      dependsOn: [],
      adapterConfig: { scenario: 'hang_until_cancel' }
    });
    const taskB = await runtime.createAndDispatchTask({
      principalId: 'tester',
      workflowId: wf.id,
      agentType: 'fake',
      prompt: 'Hold conflicting lease on src/',
      selector: {},
      dependsOn: [],
      adapterConfig: { scenario: 'hang_until_cancel' }
    });

    const runA = taskA.data.run!;
    const runB = taskB.data.run!;

    // 1. Create isolated worktree for Run A and modify src/app.ts
    const wt = await workspaceManager.createWorktree({ repoPath: repoDir, runId: runA.id });
    fs.writeFileSync(path.join(wt.worktreePath, 'src', 'app.ts'), 'export const version = 2;\n', 'utf8');

    const diffInfo = await workspaceManager.getWorktreeDiff(wt.worktreePath, wt.baseCommit);
    expect(diffInfo.changedFiles.map((f) => f.path)).toContain('src/app.ts');
    expect(diffInfo.diff).toContain('+export const version = 2;');

    // 2. Run B holds a WRITE lease on parent directory `src` -> overlaps `src/app.ts`
    runtime.acquireResourceLease({
      principalId: 'tester',
      resourceKey: 'src',
      taskId: taskB.data.task.id,
      runId: runB.id,
      fencingToken: runB.fencing_token,
      mode: 'WRITE',
      ttlMs: 60_000
    });

    // Run A trying to acquire lease on `src/app.ts` MUST get 409 RESOURCE_LEASE_CONFLICT
    expect(() =>
      runtime.acquireResourceLease({
        principalId: 'tester',
        resourceKey: 'src/app.ts',
        taskId: taskA.data.task.id,
        runId: runA.id,
        fencingToken: runA.fencing_token,
        mode: 'WRITE',
        ttlMs: 60_000
      })
    ).toThrow(/conflicts with active WRITE lease/);

    // Merge Gate MUST block at lease_check while Run B holds the conflicting lease
    const blocked = await workspaceManager.mergeWithGate({
      repoPath: repoDir,
      worktreePath: wt.worktreePath,
      branchName: wt.branchName,
      baseCommit: wt.baseCommit,
      runId: runA.id
    });
    expect(blocked.merged).toBe(false);
    expect(blocked.stage).toBe('lease_check');

    // Release Run B's lease by cancelling Task B
    await runtime.cancelTaskCascade(taskB.data.task.id);
    expect(store.listActiveResourceLeases(wf.id).length).toBe(0);

    // 3. Reject non-whitelisted command & shell metacharacters
    await expect(
      workspaceManager.mergeWithGate({
        repoPath: repoDir,
        worktreePath: wt.worktreePath,
        branchName: wt.branchName,
        baseCommit: wt.baseCommit,
        runId: runA.id,
        verificationCommands: [{ command: 'rm', args: ['-rf', '/'] }]
      })
    ).rejects.toMatchObject({ statusCode: 400, code: 'VERIFICATION_COMMAND_REJECTED' });

    await expect(
      workspaceManager.mergeWithGate({
        repoPath: repoDir,
        worktreePath: wt.worktreePath,
        branchName: wt.branchName,
        baseCommit: wt.baseCommit,
        runId: runA.id,
        verificationCommands: [{ command: 'node', args: ['-e', 'process.exit(0); && whoami'] }]
      })
    ).rejects.toMatchObject({ statusCode: 400, code: 'VERIFICATION_COMMAND_REJECTED' });

    // 4. Failing whitelisted verification command blocks merge
    const failScript = path.join(tmpDir, 'verify-fail.cjs');
    const passScript = path.join(tmpDir, 'verify-pass.cjs');
    fs.writeFileSync(failScript, 'process.exit(1);\n', 'utf8');
    fs.writeFileSync(passScript, 'console.log("ok");\n', 'utf8');

    const failedVerify = await workspaceManager.mergeWithGate({
      repoPath: repoDir,
      worktreePath: wt.worktreePath,
      branchName: wt.branchName,
      baseCommit: wt.baseCommit,
      runId: runA.id,
      verificationCommands: [{ command: process.execPath, args: [failScript] }],
      allowedCommandBinaries: ['node']
    });
    expect(failedVerify.merged).toBe(false);
    expect(failedVerify.stage).toBe('verification');
    expect(fs.readFileSync(path.join(repoDir, 'src', 'app.ts'), 'utf8')).toContain('version = 1');

    // 5. Passing whitelisted verification merges cleanly into main repo
    const merged = await workspaceManager.mergeWithGate({
      repoPath: repoDir,
      worktreePath: wt.worktreePath,
      branchName: wt.branchName,
      baseCommit: wt.baseCommit,
      runId: runA.id,
      verificationCommands: [{ command: process.execPath, args: [passScript] }],
      allowedCommandBinaries: ['node']
    });
    expect(merged.merged).toBe(true);
    expect(merged.stage).toBe('completed');
    expect(fs.readFileSync(path.join(repoDir, 'src', 'app.ts'), 'utf8')).toContain('version = 2');

    // 6. One-click rollback restores main repo to exact pre-merge state
    await workspaceManager.rollbackMerge(repoDir, merged.rollbackCommit);
    expect(fs.readFileSync(path.join(repoDir, 'src', 'app.ts'), 'utf8')).toContain('version = 1');

    await workspaceManager.cleanupWorktree(repoDir, wt.worktreePath, wt.branchName);
    await runtime.cancelTaskCascade(taskA.data.task.id);
  });

  it('exposes Zero-Credential Streamable HTTP MCP tools and enforces versioning & abort restrictions', async () => {
    const app = await buildApp(runtime);
    const wf = runtime.createWorkflow({
      principalId: 'tester',
      goal: 'MCP zero-credential verification',
      maxDepth: 2,
      maxTokens: 50_000,
      ttlMs: 60_000
    }).data;

    const created = await runtime.createAndDispatchTask({
      principalId: 'tester',
      workflowId: wf.id,
      agentType: 'fake',
      prompt: 'Hold run open',
      selector: {},
      dependsOn: [],
      adapterConfig: { scenario: 'hang_until_cancel' }
    });
    const { task, run } = created.data;

    // 1. MCP initialize & tools/list
    const initRes = await app.inject({
      method: 'POST',
      url: '/mcp',
      payload: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }
    });
    expect(initRes.statusCode).toBe(200);
    expect(initRes.json().result.serverInfo.name).toBe('agent-coordination-infra-mcp');

    const listRes = await app.inject({
      method: 'POST',
      url: '/mcp',
      payload: { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }
    });
    const toolNames = listRes.json().result.tools.map((t: { name: string }) => t.name);
    expect(toolNames).toContain('coord_publish_artifact');
    expect(toolNames).toContain('coord_acquire_lease');

    // 2. Publish two versions of an immutable artifact via MCP
    const pub1 = await app.inject({
      method: 'POST',
      url: '/mcp',
      payload: {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'coord_publish_artifact',
          arguments: {
            workflowId: wf.id,
            taskId: task.id,
            runId: run!.id,
            fencingToken: run!.fencing_token,
            name: 'design-doc.md',
            uri: 'file://artifacts/design-v1.md',
            content: '# v1'
          }
        }
      }
    });
    expect(pub1.json().result.isError).toBe(false);
    expect(JSON.parse(pub1.json().result.content[0].text).version).toBe(1);

    const pub2 = await app.inject({
      method: 'POST',
      url: '/mcp',
      payload: {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'coord_publish_artifact',
          arguments: {
            workflowId: wf.id,
            taskId: task.id,
            runId: run!.id,
            fencingToken: run!.fencing_token,
            name: 'design-doc.md',
            uri: 'file://artifacts/design-v2.md',
            content: '# v2'
          }
        }
      }
    });
    expect(JSON.parse(pub2.json().result.content[0].text).version).toBe(2);

    // 3. Zero-credential MCP blocks destructive `abort` mailbox kind
    const abortRes = await app.inject({
      method: 'POST',
      url: '/mcp',
      payload: {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'coord_send_mailbox',
          arguments: {
            taskId: task.id,
            kind: 'abort',
            payload: { reason: 'unauthorized' }
          }
        }
      }
    });
    expect(abortRes.json().result.isError).toBe(true);
    expect(JSON.parse(abortRes.json().result.content[0].text).code).toBe('MCP_FORBIDDEN_KIND');

    await runtime.cancelTaskCascade(task.id);
    await app.close();
  });
});
