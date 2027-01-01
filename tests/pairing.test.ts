import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { GaplessEventBus } from '../src/events/event-bus.js';
import { CoordinatorRuntime } from '../src/runtime/coordinator.js';
import { buildApp } from '../src/server/app.js';
import { registerPairing } from '../src/server/pairing.js';
import { CoordinationStore } from '../src/store/database.js';
import { RemoteWsNodeTransport } from '../src/transport/remote-ws-transport.js';

it('guards the pairing management API even when disabled', async () => {
  const store = new CoordinationStore(':memory:');
  const bus = new GaplessEventBus(store);
  const app = await buildApp(new CoordinatorRuntime(store, bus, new RemoteWsNodeTransport(store, bus)));
  try {
    const request = { method: 'POST' as const, url: '/v1/pairing' };
    const headers = { 'x-coord-pairing': '1' };
    expect((await app.inject(request)).statusCode).toBe(403);
    expect((await app.inject({ ...request, headers, remoteAddress: '192.168.1.2' })).statusCode).toBe(403);
    expect((await app.inject({ ...request, headers })).statusCode).toBe(503);
    const page = (await app.inject('/ui')).body;
    expect(page).toContain('btn-pair');
    expect(() => new Function(page.split('<script>')[1].split('</script>')[0])).not.toThrow();
  } finally {
    await app.close();
    store.close();
  }
});

it('isolates the TLS gateway and issues single-use, expiring and revocable commands', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-pair-'));
  const app = Fastify();
  const store = new CoordinationStore(':memory:');
  try {
    const openssl = 'C:/Program Files/Git/usr/bin/openssl.exe';
    fs.writeFileSync(path.join(tmp, 'req.cnf'), '[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\nCN=localhost\n[ext]\nsubjectAltName=IP:127.0.0.1\n');
    execFileSync(fs.existsSync(openssl) ? openssl : 'openssl', [
      'req', '-config', 'req.cnf', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', 'key.pem', '-out', 'cert.pem', '-days', '1'
    ], { cwd: tmp, stdio: 'ignore' });
    const gateway = await registerPairing(app, store, new RemoteWsNodeTransport(store, new GaplessEventBus(store)), {
      address: '127.0.0.1', port: 4603, bindPort: 0,
      cert: fs.readFileSync(path.join(tmp, 'cert.pem'), 'utf8'),
      key: fs.readFileSync(path.join(tmp, 'key.pem'), 'utf8')
    }, ['reserved']);
    await app.ready();
    const issue = (nodeId = 'worker-b') => app.inject({
      method: 'POST', url: '/v1/pairing', payload: { nodeId, toolsOnly: true }
    });
    const redeem = (cmd: string) => gateway.inject({
      method: 'POST', url: cmd.includes('curl.exe') ? '/pair/ps1' : '/pair/sh',
      headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: cmd.split('-d "')[1].split('"')[0]
    });
    expect((await gateway.inject('/ui')).statusCode).toBe(404);
    expect((await issue('reserved')).statusCode).toBe(409);
    const first = (await issue()).json();
    await app.inject({ method: 'DELETE', url: '/v1/pairing/' + first.id });
    expect((await redeem(first.sh)).statusCode).toBe(403);
    const expired = (await issue()).json();
    const now = vi.spyOn(Date, 'now').mockReturnValue(expired.expiresAt);
    expect((await redeem(expired.sh)).statusCode).toBe(403);
    now.mockRestore();
    const cmd = (await issue()).json();
    expect(cmd.sh.includes('--pinnedpubkey')).toBe(true);
    const bash = 'C:/Program Files/Git/bin/bash.exe';
    const script = await redeem(cmd.sh);
    expect(script.statusCode).toBe(200);
    execFileSync(fs.existsSync(bash) ? bash : 'bash', ['-n'], { input: script.body, stdio: 'pipe' });
    expect((await redeem(cmd.ps1)).statusCode).toBe(403);
    const race = (await issue()).json();
    const results = await Promise.all([redeem(race.sh), redeem(race.ps1)]);
    expect(results.map(r => r.statusCode).sort()).toEqual([200, 403]);
    expect((await redeem((await issue()).json().ps1)).body.includes('connect.ps1')).toBe(true);
    expect(store.db.prepare('SELECT node_id, tools_only FROM paired_workers').all())
      .toEqual([{ node_id: 'worker-b', tools_only: 1 }]);
  } finally {
    vi.restoreAllMocks();
    await app.close();
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
