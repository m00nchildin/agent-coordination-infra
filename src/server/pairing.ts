import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isIPv4 } from 'node:net';
import Fastify, { type FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';
import { z } from 'zod';
import { REMOTE_TOOL_LIMITS } from '../protocol/remote-tools.js';
import type { CoordinationStore } from '../store/database.js';
import type { RemoteWsNodeTransport } from '../transport/remote-ws-transport.js';

export interface PairingOptions {
  address: string;
  port: number;
  bindAddress?: string;
  bindPort?: number;
  cert: string;
  key: string;
}

interface Invite {
  id: string;
  nodeId: string;
  digest: string;
  expiresAt: number;
  toolsOnly: boolean;
}

const hash = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
const secret = () => crypto.randomBytes(32).toString('base64url');
const requestSchema = z.object({
  nodeId: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,47}$/),
  toolsOnly: z.boolean()
}).strict();

function installer(extension: string) {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const dir = path.basename(root) === 'dist' ? path.dirname(root) : root;
  return fs.readFileSync(path.join(dir, 'install.' + extension), 'utf8').replaceAll('\r', '');
}

function bootstrap(platform: 'sh' | 'ps1', invite: Invite, endpoint: string, cert: string, token: string) {
  const { nodeId, toolsOnly } = invite;
  const files = {
    'server.pem': cert,
    'node.token': token,
    ['install.' + platform]: installer(platform)
  };
  if (platform === 'sh') {
    const args = '--node-id ' + nodeId + ' --control-plane ' + endpoint + (toolsOnly ? ' --tools-only' : '');
    const launcher = [
      '#!/usr/bin/env bash', 'set -eu', 'dir=$(cd "$(dirname "$0")" && pwd -P)',
      'export NODE_EXTRA_CA_CERTS="$dir/server.pem"',
      'export COORD_NODE_TOKEN="$(cat "$dir/node.token")"',
      'exec bash "$dir/install.sh" worker ' + args + ' "$@"'
    ].join('\n');
    return [
      'set -euo pipefail', 'pair_worker() {', 'umask 077',
      'dir="${COORD_INSTALL_DIR:-$HOME/.agent-coordination}/paired/' + nodeId + '"',
      'mkdir -p "$dir"', 'chmod 700 "$dir"',
      ...Object.entries({ ...files, 'connect.sh': launcher }).map(([name, data]) =>
        `cat > "$dir/${name}" <<'COORD_FILE'\n${data.trim()}\nCOORD_FILE`),
      'chmod 600 "$dir/node.token"', 'echo "Reconnect: bash $dir/connect.sh"',
      'exec bash "$dir/connect.sh"', '}', 'pair_worker', ''
    ].join('\n');
  }
  const launcher = [
    "$ErrorActionPreference = 'Stop'",
    "$env:NODE_EXTRA_CA_CERTS = Join-Path $PSScriptRoot 'server.pem'",
    "$env:COORD_NODE_TOKEN = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'node.token')).Trim()",
    `$options = @('--node-id','${nodeId}','--control-plane','${endpoint}'${toolsOnly ? ",'--tools-only'" : ''}) + $args`,
    "& (Join-Path $PSScriptRoot 'install.ps1') -Mode worker -WorkerArgs $options"
  ].join('\n');
  return [
    '& {', "$ErrorActionPreference = 'Stop'",
    "$root = if ($env:COORD_INSTALL_DIR) { $env:COORD_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA 'agent-coordination' }",
    `$dir = Join-Path $root 'paired\\${nodeId}'`,
    '[void][IO.Directory]::CreateDirectory($dir)',
    ...Object.entries({ ...files, 'connect.ps1': launcher }).map(([name, data]) =>
      `[IO.File]::WriteAllBytes((Join-Path $dir '${name}'),[Convert]::FromBase64String('${Buffer.from(data).toString('base64')}'))`),
    'Write-Host "Reconnect: $dir\\connect.ps1"',
    "& (Join-Path $dir 'connect.ps1')", '}', ''
  ].join('\n');
}

export async function registerPairing(
  app: FastifyInstance, store: CoordinationStore, transport: RemoteWsNodeTransport,
  options: PairingOptions, reservedNodes: string[] = []
) {
  const { address, port, key } = options;
  const certificate = new crypto.X509Certificate(options.cert);
  if (!isIPv4(address) || !certificate.checkIP(address) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Pairing requires a valid port and IPv4 address matching the TLS certificate');
  }
  const cert = certificate.toString();
  const pin = crypto.createHash('sha256').update(certificate.publicKey.export({ type: 'spki', format: 'der' })).digest('base64');
  const origin = address + ':' + port;
  const endpoint = 'wss://' + origin + '/v1/nodes/connect';
  const invites = new Map<string, Invite>();
  const paired = store.db.prepare('SELECT node_id FROM paired_workers WHERE node_id = ?');
  const lookup = store.db.prepare('SELECT node_id, tools_only FROM paired_workers WHERE token_hash = ?');
  const save = store.db.prepare(`INSERT INTO paired_workers(node_id, token_hash, tools_only) VALUES (?, ?, ?)
    ON CONFLICT(node_id) DO UPDATE SET token_hash = excluded.token_hash, tools_only = excluded.tools_only`);
  const unavailable = (id: string) => /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(id) ||
    id === 'local-worker' || reservedNodes.includes(id) ||
    transport.isNodeConnected(id) || (store.getNode(id) && !paired.get(id));

  // Keep the administrative API off the network-facing TLS listener.
  app.post('/v1/pairing', async (req, reply) => {
    const { nodeId, toolsOnly } = requestSchema.parse(req.body);
    if (unavailable(nodeId)) return reply.code(409).send({ message: '节点已在线或名称已保留，请换一个名称' });
    for (const [id, item] of invites) {
      if (item.expiresAt <= Date.now() || item.nodeId === nodeId) invites.delete(id);
    }
    if (invites.size >= 64) return reply.code(429).send({ message: '待配对设备过多' });
    const code = secret();
    const id = crypto.randomUUID();
    const expiresAt = Date.now() + 30 * 60_000;
    invites.set(id, { id, nodeId, toolsOnly, digest: hash(code), expiresAt });
    const flags = `--noproxy "*" -kfsS --pinnedpubkey "sha256//${pin}" -d "${code}" https://${origin}/pair/`;
    return reply.header('Cache-Control', 'no-store').send({
      id, expiresAt, endpoint,
      sh: 'curl ' + flags + 'sh | bash',
      ps1: '& ([scriptblock]::Create((curl.exe ' + flags + 'ps1 | Out-String)))'
    });
  });

  app.get('/v1/pairing/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const item = invites.get(id);
    return reply.header('Cache-Control', 'no-store').send({ pending: !!item && item.expiresAt > Date.now() });
  });
  app.delete('/v1/pairing/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!invites.delete(id)) return reply.code(410).send({ message: '命令已使用或已失效' });
    return { revoked: true };
  });

  const gateway = Fastify({ https: { key, cert: options.cert }, bodyLimit: 128, logger: false });
  await gateway.register(websocket, { options: { maxPayload: REMOTE_TOOL_LIMITS.MAX_WS_FRAME_BYTES } });
  gateway.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => done(null, body));
  gateway.post('/pair/:platform', async (req, reply) => {
    const { platform } = req.params as { platform: string };
    const digest = typeof req.body === 'string' ? hash(req.body) : '';
    const item = [...invites.values()].find(invite => invite.digest === digest);
    if (!item || item.expiresAt <= Date.now() || req.headers.origin ||
        (platform !== 'sh' && platform !== 'ps1') || unavailable(item.nodeId)) {
      return reply.code(403).send({ message: 'Invalid or expired pairing command' });
    }
    // No await between lookup and consumption. Only hashes survive redemption.
    const token = secret();
    const script = bootstrap(platform, item, endpoint, cert, token);
    save.run(item.nodeId, hash(token), Number(item.toolsOnly));
    invites.delete(item.id);
    return reply.header('Cache-Control', 'no-store').type('text/plain').send(script);
  });
  gateway.get('/v1/nodes/connect', {
    websocket: true,
    preValidation: async (req, reply) => {
      const auth = req.headers.authorization;
      if (req.headers.origin || !auth?.startsWith('Bearer ') || !lookup.get(hash(auth.slice(7)))) {
        return reply.code(401).send();
      }
    }
  }, (socket, req) => {
    const row = lookup.get(hash(req.headers.authorization!.slice(7))) as { node_id: string; tools_only: number } | undefined;
    if (!row || reservedNodes.includes(row.node_id)) return socket.close(4003, 'Invalid credential');
    transport.attachWorkerSocket(socket, row.node_id, Boolean(row.tools_only));
  });
  app.addHook('onReady', async () => {
    await gateway.listen({ host: options.bindAddress ?? address, port: options.bindPort ?? port });
  });
  app.addHook('onClose', async () => { await gateway.close(); });
  return gateway;
}
