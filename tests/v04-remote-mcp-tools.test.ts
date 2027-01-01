import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GaplessEventBus } from '../src/events/event-bus.js';
import { CoordinatorRuntime, LocalNodeTransport } from '../src/runtime/coordinator.js';
import { RemoteToolRouter } from '../src/runtime/remote-tool-router.js';
import { buildApp } from '../src/server/app.js';
import { CoordinationStore } from '../src/store/database.js';
import {
  CompositeNodeTransport,
  RemoteWsNodeTransport
} from '../src/transport/remote-ws-transport.js';
import { WorkerDaemon } from '../src/worker/daemon.js';
import { LocalToolExecutor } from '../src/worker/tool-executor.js';

function createFixtureRepo(baseDir: string): { repoDir: string; escapePath: string } {
  const repoDir = path.join(baseDir, 'repo-b');
  const outsideFile = path.join(baseDir, 'outside-secret.txt');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'node_modules', 'pkg'), { recursive: true });

  fs.writeFileSync(outsideFile, 'OUTSIDE_SECRET_DO_NOT_READ\n');
  fs.writeFileSync(path.join(repoDir, '.env'), 'API_SECRET=super-secret-env\n');
  fs.writeFileSync(path.join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  fs.writeFileSync(path.join(repoDir, 'node_modules', 'pkg', 'index.js'), 'export const dep = 1;\n');

  fs.writeFileSync(
    path.join(repoDir, 'src', 'index.ts'),
    [
      'export interface ShutdownOrder {',
      '  first: string;',
      '  second: string;',
      '}',
      '',
      'export function verifyShutdownSequence(): ShutdownOrder {',
      '  const marker = "UNIQUE_MARKER_B_98765";',
      '  // First stop heartbeat monitor, then close app and transport',
      '  return { first: "heartbeatMonitor", second: marker };',
      '}',
      '',
      'export class CoordinationService {',
      '  public readonly contactPhone = "13812345678";',
      '  public shutdown(): void {',
      '    verifyShutdownSequence();',
      '  }',
      '}',
      ''
    ].join('\n')
  );

  fs.writeFileSync(
    path.join(repoDir, 'src', 'high-risk.ts'),
    'export const awsKey = "AKIAIOSFODNN7EXAMPLE";\n'
  );

  fs.writeFileSync(
    path.join(repoDir, 'src', 'long-line.ts'),
    `export const big = "${'A'.repeat(5000)}";\n`
  );

  fs.writeFileSync(path.join(repoDir, 'src', 'script.py'), 'def hello():\n    return 42\n');

  const link = path.join(repoDir, 'src', 'escape-link.ts');
  try {
    fs.symlinkSync(outsideFile, link);
    return { repoDir, escapePath: 'src/escape-link.ts' };
  } catch (err) {
    if (process.platform !== 'win32' || (err as NodeJS.ErrnoException).code !== 'EPERM') throw err;
    // Windows junctions exercise the same boundary without requiring Developer Mode.
    const outsideDir = path.join(baseDir, 'outside');
    fs.mkdirSync(outsideDir);
    fs.copyFileSync(outsideFile, path.join(outsideDir, 'secret.ts'));
    fs.symlinkSync(outsideDir, link, 'junction');
    return { repoDir, escapePath: 'src/escape-link.ts/secret.ts' };
  }
}

describe('v0.4 Remote Read-Only MCP Tools (P0 Local Executor + P1/P2 Dual-Machine + P3 AST & Audit)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it('P0: LocalToolExecutor enforces path/symlink jail, secret blocking, DLP-before-search, version check & TS AST find_symbol', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-v04-p0-'));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const { repoDir, escapePath } = createFixtureRepo(tmpDir);

    const executor = new LocalToolExecutor([
      {
        repoId: 'infra',
        rootDir: repoDir,
        allowedSubdirs: ['src']
      }
    ]);

    // 1. list_files filters out .git, node_modules, .env, symlinks
    const rootList = await executor.execute({ repoId: 'infra', op: 'list_files', args: { path: '' } });
    expect(rootList.ok).toBe(true);
    expect((rootList.data?.entries as Array<{ path: string }>).map((e) => e.path)).toEqual(['src']);

    const srcList = await executor.execute({ repoId: 'infra', op: 'list_files', args: { path: 'src' } });
    expect(srcList.ok).toBe(true);
    const srcNames = (srcList.data?.entries as Array<{ path: string }>).map((e) => e.path);
    expect(srcNames).toContain('src/index.ts');
    expect(srcNames).not.toContain('src/escape-link.ts'); // symlink filtered out

    // 2. Path traversal, absolute path, drive letter, UNC, ADS, symlink, .env -> unified PATH_UNAVAILABLE
    for (const badPath of [
      '../outside-secret.txt',
      '/etc/passwd',
      'C:\\Windows\\System32\\cmd.exe',
      '\\\\server\\share\\file.ts',
      'src/index.ts:ads',
      escapePath,
      '.env',
      '.git/HEAD',
      'node_modules/pkg/index.js',
      'src/does-not-exist.ts'
    ]) {
      const res = await executor.execute({
        repoId: 'infra',
        op: 'read_file',
        args: { path: badPath, startLine: 1, endLine: 5 }
      });
      expect(res.ok).toBe(false);
      expect(res.errorCode).toBe('PATH_UNAVAILABLE');
    }

    // 3. High-risk secret file blocked on read_file & skipped in search
    const hrRead = await executor.execute({
      repoId: 'infra',
      op: 'read_file',
      args: { path: 'src/high-risk.ts', startLine: 1, endLine: 5 }
    });
    expect(hrRead.ok).toBe(false);
    expect(hrRead.errorCode).toBe('HIGH_RISK_SECRET_BLOCKED');

    const hrSearch = await executor.execute({
      repoId: 'infra',
      op: 'search',
      args: { query: 'AKIAIOSFODNN7EXAMPLE' }
    });
    expect(hrSearch.ok).toBe(true);
    expect((hrSearch.data?.matches as unknown[]).length).toBe(0);

    // 4. DLP redaction happens BEFORE search & read_file (phone number masked, raw phone not searchable)
    const phoneSearch = await executor.execute({
      repoId: 'infra',
      op: 'search',
      args: { query: '13812345678' }
    });
    expect(phoneSearch.ok).toBe(true);
    expect((phoneSearch.data?.matches as unknown[]).length).toBe(0);

    const readIdx = await executor.execute({
      repoId: 'infra',
      op: 'read_file',
      args: { path: 'src/index.ts', startLine: 6, endLine: 16 }
    });
    expect(readIdx.ok).toBe(true);
    expect(String(readIdx.data?.text)).toContain('UNIQUE_MARKER_B_98765');
    expect(String(readIdx.data?.text)).toContain('138****5678');
    expect(String(readIdx.data?.text)).not.toContain('13812345678');
    expect(readIdx.data?.redacted).toBe(true);
    const version = String(readIdx.data?.version);

    // 5. STALE_FILE detection when expectedVersion mismatches
    const staleRes = await executor.execute({
      repoId: 'infra',
      op: 'read_file',
      args: { path: 'src/index.ts', startLine: 6, endLine: 10, expectedVersion: 'wrong-version' }
    });
    expect(staleRes.ok).toBe(false);
    expect(staleRes.errorCode).toBe('STALE_FILE');

    const freshRes = await executor.execute({
      repoId: 'infra',
      op: 'read_file',
      args: { path: 'src/index.ts', startLine: 6, endLine: 10, expectedVersion: version }
    });
    expect(freshRes.ok).toBe(true);

    // 6. LINE_TOO_LONG error on single-line budget overflow
    const longRes = await executor.execute({
      repoId: 'infra',
      op: 'read_file',
      args: { path: 'src/long-line.ts', startLine: 1, endLine: 1 }
    });
    expect(longRes.ok).toBe(false);
    expect(longRes.errorCode).toBe('LINE_TOO_LONG');

    // 7. TS/JS AST find_symbol + UNSUPPORTED_LANGUAGE on .py
    const symRes = await executor.execute({
      repoId: 'infra',
      op: 'find_symbol',
      args: { symbol: 'verifyShutdownSequence', path: 'src' }
    });
    expect(symRes.ok).toBe(true);
    const symMatches = symRes.data?.matches as Array<{ path: string; line: number; kind: string }>;
    expect(symMatches.length).toBe(1);
    expect(symMatches[0].path).toBe('src/index.ts');
    expect(symMatches[0].line).toBe(6);
    expect(symMatches[0].kind).toBe('function');

    const pySymRes = await executor.execute({
      repoId: 'infra',
      op: 'find_symbol',
      args: { symbol: 'hello', path: 'src/script.py' }
    });
    expect(pySymRes.ok).toBe(false);
    expect(pySymRes.errorCode).toBe('UNSUPPORTED_LANGUAGE');
  });

  it('P1–P3: Full dual-machine flow over isolated /mcp/remote, tools-only Worker B, token scoping, dedup, quota, revocation & zero-content audit', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-v04-e2e-'));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const { repoDir } = createFixtureRepo(tmpDir);

    const store = new CoordinationStore(path.join(tmpDir, 'coord.db'));
    const eventBus = new GaplessEventBus(store);
    const localTransport = new LocalNodeTransport();
    const remoteTransport = new RemoteWsNodeTransport(store, eventBus);
    const transport = new CompositeNodeTransport(localTransport, remoteTransport);
    const runtime = new CoordinatorRuntime(store, eventBus, transport);
    const remoteToolRouter = new RemoteToolRouter(store, eventBus, remoteTransport, {
      hmacSecret: 'test-hmac-secret',
      perMinuteLimit: 20,
      dailyBytesLimit: 100_000,
      maxNodeConcurrency: 4,
      maxPrincipalConcurrency: 2
    });

    const adminToken = 'admin-secret-token';
    const workerBToken = 'worker-b-dedicated-secret';
    const app = await buildApp(runtime, {
      apiToken: adminToken,
      nodeTokens: { 'worker-b-readonly': workerBToken },
      remoteTransport,
      remoteToolRouter
    });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const addr = app.server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const wsUrl = `ws://127.0.0.1:${port}/v1/nodes/connect`;

    // Start tools-only Worker B (zero model adapters)
    const workerB = new WorkerDaemon({
      controlPlaneUrl: wsUrl,
      nodeId: 'worker-b-readonly',
      apiToken: workerBToken,
      mode: 'tools-only',
      repos: [{ repoId: 'infra', rootDir: repoDir, allowedSubdirs: ['src'] }],
      maxToolConcurrency: 4,
      heartbeatIntervalMs: 1000
    });
    cleanups.push(async () => {
      await workerB.stop();
      await app.close();
      await transport.shutdown();
      store.close();
    });

    await workerB.start();
    expect(workerB.localTransport).toBeUndefined(); // Zero model adapters instantiated

    // Verify NodeScheduler excludes tools-only Worker B even when explicitly pinned
    expect(() =>
      runtime.scheduler.selectNode({ nodeId: 'worker-b-readonly' }, 'fake')
    ).toThrow(/NO_ELIGIBLE_NODE|not ONLINE|does not accept agent runs/);

    // Admin registers pre-authorized target (default deny unless enabled + allowExternalModel)
    const targetRes = await app.inject({
      method: 'POST',
      url: '/v1/remote-tools/targets',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        id: 'infra-read',
        nodeId: 'worker-b-readonly',
        repoId: 'infra',
        ownerUid: 'owner-b',
        description: 'Read-only access to B infra src',
        allowedPrincipals: ['alice'],
        allowedTeams: [],
        allowedOps: ['list_files', 'search', 'read_file', 'find_symbol'],
        allowExternalModel: true,
        enabled: true
      }
    });
    expect(targetRes.statusCode).toBe(201);

    // Admin issues revocable client token for A (alice) and unauthorized caller (bob)
    const aliceTokRes = await app.inject({
      method: 'POST',
      url: '/v1/remote-tools/tokens',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { principalId: 'alice', team: 'team-a', ttlMs: 3600_000 }
    });
    expect(aliceTokRes.statusCode).toBe(201);
    const aliceToken = (aliceTokRes.json() as { token: string; id: string }).token;
    const aliceTokenId = (aliceTokRes.json() as { token: string; id: string }).id;

    const bobTokRes = await app.inject({
      method: 'POST',
      url: '/v1/remote-tools/tokens',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { principalId: 'bob', team: 'team-other', ttlMs: 3600_000 }
    });
    const bobToken = (bobTokRes.json() as { token: string }).token;

    // 1. Remote client token is strictly blocked from legacy /mcp, /v1/tasks, /v1/nodes
    for (const url of ['/mcp', '/v1/nodes', '/v1/workflows']) {
      const blocked = await app.inject({
        method: url === '/mcp' ? 'POST' : 'GET',
        url,
        headers: { authorization: `Bearer ${aliceToken}` },
        payload: url === '/mcp' ? { jsonrpc: '2.0', id: 1, method: 'tools/list' } : undefined
      });
      expect(blocked.statusCode).toBe(403);
    }

    // Helper for calling POST /mcp/remote
    const callRemoteMcp = async (token: string, method: string, params?: Record<string, unknown>) => {
      const res = await app.inject({
        method: 'POST',
        url: '/mcp/remote',
        headers: { authorization: `Bearer ${token}` },
        payload: { jsonrpc: '2.0', id: 1, method, params }
      });
      return { statusCode: res.statusCode, body: res.json() as Record<string, unknown> };
    };

    // 2. tools/list exposes ONLY the 5 remote read-only tools (no coord_ask_agent)
    const listTools = await callRemoteMcp(aliceToken, 'tools/list');
    expect(listTools.statusCode).toBe(200);
    const toolNames = (
      (listTools.body.result as { tools: Array<{ name: string }> }).tools
    ).map((t) => t.name);
    expect(toolNames).toEqual([
      'coord_remote_catalog',
      'coord_remote_list_files',
      'coord_remote_search',
      'coord_remote_read_file',
      'coord_remote_find_symbol'
    ]);

    // 3. Extra unknown arguments are strictly rejected
    const badArgs = await callRemoteMcp(aliceToken, 'tools/call', {
      name: 'coord_remote_search',
      arguments: { targetId: 'infra-read', query: 'shutdown', nodeId: 'hack-node' }
    });
    const badArgsResult = badArgs.body.result as { isError: boolean; content: Array<{ text: string }> };
    expect(badArgsResult.isError).toBe(true);
    expect(JSON.parse(badArgsResult.content[0].text).errorCode).toBe('INVALID_ARGS');

    // 4. Unauthorized caller (bob) sees empty catalog and gets ACCESS_DENIED without creating any Run
    const bobCatalog = await callRemoteMcp(bobToken, 'tools/call', {
      name: 'coord_remote_catalog',
      arguments: {}
    });
    const bobTargets = JSON.parse(
      (bobCatalog.body.result as { content: Array<{ text: string }> }).content[0].text
    ).targets;
    expect(bobTargets).toEqual([]);

    const bobSearch = await callRemoteMcp(bobToken, 'tools/call', {
      name: 'coord_remote_search',
      arguments: { targetId: 'infra-read', query: 'UNIQUE_MARKER_B_98765' }
    });
    const bobSearchRes = bobSearch.body.result as { isError: boolean; content: Array<{ text: string }> };
    expect(bobSearchRes.isError).toBe(true);
    expect(JSON.parse(bobSearchRes.content[0].text).errorCode).toBe('ACCESS_DENIED');
    expect(store.listWorkflows(50).length).toBe(0); // Never created an empty Run or workflow

    // 5. Authorized caller (alice): catalog -> search -> read_file -> find_symbol
    const aliceCatalog = await callRemoteMcp(aliceToken, 'tools/call', {
      name: 'coord_remote_catalog',
      arguments: { query: 'infra' }
    });
    const catalogPayload = JSON.parse(
      (aliceCatalog.body.result as { content: Array<{ text: string }> }).content[0].text
    );
    expect(catalogPayload.externalData).toBe(true);
    expect(catalogPayload.targets.length).toBe(1);
    expect(catalogPayload.targets[0].targetId).toBe('infra-read');
    expect(JSON.stringify(catalogPayload)).not.toContain(repoDir); // Never exposes disk paths

    const searchCall = await callRemoteMcp(aliceToken, 'tools/call', {
      name: 'coord_remote_search',
      arguments: {
        targetId: 'infra-read',
        query: 'UNIQUE_MARKER_B_98765',
        clientRequestId: 'req-search-1'
      }
    });
    const searchResult = searchCall.body.result as { isError: boolean; content: Array<{ text: string }> };
    expect(searchResult.isError).toBe(false);
    const searchJson = JSON.parse(searchResult.content[0].text);
    expect(searchJson.matches.length).toBe(1);
    expect(searchJson.matches[0].path).toBe('src/index.ts');
    expect(searchJson.matches[0].line).toBe(7);
    const fileVersion = searchJson.matches[0].version;

    // Dedup: repeating same clientRequestId with same args returns status marker WITHOUT replaying content
    const replayCall = await callRemoteMcp(aliceToken, 'tools/call', {
      name: 'coord_remote_search',
      arguments: {
        targetId: 'infra-read',
        query: 'UNIQUE_MARKER_B_98765',
        clientRequestId: 'req-search-1'
      }
    });
    const replayJson = JSON.parse(
      (replayCall.body.result as { content: Array<{ text: string }> }).content[0].text
    );
    expect(replayJson.deduplicated).toBe(true);
    expect(replayJson.requestId).toBe(searchJson.requestId);
    expect(replayJson.matches).toBeUndefined(); // Never replays persisted file content

    // Dedup conflict: same clientRequestId with different args -> REQUEST_CONFLICT
    const conflictCall = await callRemoteMcp(aliceToken, 'tools/call', {
      name: 'coord_remote_search',
      arguments: {
        targetId: 'infra-read',
        query: 'DIFFERENT_QUERY',
        clientRequestId: 'req-search-1'
      }
    });
    const conflictRes = conflictCall.body.result as { isError: boolean; content: Array<{ text: string }> };
    expect(conflictRes.isError).toBe(true);
    expect(JSON.parse(conflictRes.content[0].text).errorCode).toBe('REQUEST_CONFLICT');

    // Read file with expectedVersion
    const readCall = await callRemoteMcp(aliceToken, 'tools/call', {
      name: 'coord_remote_read_file',
      arguments: {
        targetId: 'infra-read',
        path: 'src/index.ts',
        startLine: 6,
        endLine: 10,
        expectedVersion: fileVersion
      }
    });
    const readJson = JSON.parse(
      (readCall.body.result as { content: Array<{ text: string }> }).content[0].text
    );
    expect(readJson.text).toContain('UNIQUE_MARKER_B_98765');
    expect(readJson.startLine).toBe(6);
    expect(readJson.endLine).toBe(10);
    expect(readJson.nextLine).toBe(11);

    // 6. Verify single settlement, zero leaked reserved_bytes, zero leaked local worker slots, and zero content in audit
    expect(workerB.getActiveToolCount()).toBe(0);
    const usage = store.getRemoteToolUsage('alice');
    expect(usage).toBeDefined();
    expect(usage!.reserved_bytes).toBe(0);
    expect(usage!.used_bytes).toBeGreaterThan(0);

    const auditRes = await app.inject({
      method: 'GET',
      url: '/v1/remote-tools/calls',
      headers: { authorization: `Bearer ${adminToken}` }
    });
    expect(auditRes.statusCode).toBe(200);
    const auditRaw = auditRes.body;
    expect(auditRaw).not.toContain('UNIQUE_MARKER_B_98765');
    expect(auditRaw).not.toContain('heartbeatMonitor');

    // 7. Revoking alice's token immediately blocks subsequent requests
    const revokeRes = await app.inject({
      method: 'POST',
      url: `/v1/remote-tools/tokens/${aliceTokenId}/revoke`,
      headers: { authorization: `Bearer ${adminToken}` }
    });
    expect(revokeRes.statusCode).toBe(200);

    const afterRevoke = await callRemoteMcp(aliceToken, 'tools/call', {
      name: 'coord_remote_catalog',
      arguments: {}
    });
    expect(afterRevoke.statusCode).toBe(401);

    // 8. Disconnecting Worker B returns NODE_OFFLINE for any new call
    const aliceTok2 = (
      (
        await app.inject({
          method: 'POST',
          url: '/v1/remote-tools/tokens',
          headers: { authorization: `Bearer ${adminToken}` },
          payload: { principalId: 'alice', team: 'team-a', ttlMs: 3600_000 }
        })
      ).json() as { token: string }
    ).token;

    await workerB.stop();
    await new Promise((r) => setTimeout(r, 80));

    const offlineCall = await callRemoteMcp(aliceTok2, 'tools/call', {
      name: 'coord_remote_list_files',
      arguments: { targetId: 'infra-read' }
    });
    const offlineRes = offlineCall.body.result as { isError: boolean; content: Array<{ text: string }> };
    expect(offlineRes.isError).toBe(true);
    expect(JSON.parse(offlineRes.content[0].text).errorCode).toBe('NODE_OFFLINE');
  });
});
