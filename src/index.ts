import path from 'node:path';
import fs from 'node:fs';
import { AcpAdapter } from './adapters/acp-adapter.js';
import { ClaudeCodeAdapter } from './adapters/claude-code-adapter.js';
import { CodexAdapter } from './adapters/codex-adapter.js';
import { FakeAdapter } from './adapters/fake-adapter.js';
import { PiAdapter } from './adapters/pi-adapter.js';
import { GaplessEventBus } from './events/event-bus.js';
import { CoordinatorRuntime, LocalNodeTransport } from './runtime/coordinator.js';
import { RemoteToolRouter } from './runtime/remote-tool-router.js';
import { buildApp } from './server/app.js';
import { CoordinationStore } from './store/database.js';
import {
  CompositeNodeTransport,
  RemoteWsNodeTransport
} from './transport/remote-ws-transport.js';

async function main(): Promise<void> {
  const dbPath = process.env.COORD_DB_PATH ?? path.resolve(process.cwd(), 'coordination.db');
  const host = process.env.COORD_HOST ?? '127.0.0.1';
  const port = Number(process.env.COORD_PORT ?? 4600);
  const apiToken = process.env.COORD_API_TOKEN;
  const nodeTokens = process.env.COORD_NODE_TOKENS
    ? (JSON.parse(process.env.COORD_NODE_TOKENS) as Record<string, string>)
    : undefined;

  const store = new CoordinationStore(dbPath);
  const eventBus = new GaplessEventBus(store);

  const localTransport = new LocalNodeTransport();
  localTransport.registerAdapter(new FakeAdapter());
  localTransport.registerAdapter(new CodexAdapter());
  localTransport.registerAdapter(new PiAdapter());
  localTransport.registerAdapter(new ClaudeCodeAdapter());
  localTransport.registerAdapter(new AcpAdapter());

  const remoteTransport = new RemoteWsNodeTransport(store, eventBus);
  const transport = new CompositeNodeTransport(localTransport, remoteTransport);

  const runtime = new CoordinatorRuntime(store, eventBus, transport);
  const reconciled = runtime.startupReconcile();
  if (reconciled.length > 0) {
    console.log(`[startup] Reconciled ${reconciled.length} stale run(s) to INTERRUPTED`);
  }

  const remoteToolRouter = new RemoteToolRouter(store, eventBus, remoteTransport, {
    hmacSecret: process.env.COORD_DEDUP_HMAC_SECRET
  });
  const reconciledToolCalls = remoteToolRouter.startupReconcile();
  if (reconciledToolCalls.length > 0) {
    console.log(
      `[startup] Reconciled ${reconciledToolCalls.length} unfinished remote tool call(s) to INTERRUPTED`
    );
  }

  runtime.scheduler.startHeartbeatMonitor();

  const pairing = process.env.COORD_PAIR_HOST ? {
    address: process.env.COORD_PAIR_HOST,
    port: Number(process.env.COORD_PAIR_PORT ?? 4603),
    bindAddress: process.env.COORD_PAIR_BIND_HOST,
    bindPort: process.env.COORD_PAIR_BIND_PORT ? Number(process.env.COORD_PAIR_BIND_PORT) : undefined,
    cert: fs.readFileSync(process.env.COORD_PAIR_CERT ?? 'server.pem', 'utf8'),
    key: fs.readFileSync(process.env.COORD_PAIR_KEY ?? 'server.key', 'utf8')
  } : undefined;
  const app = await buildApp(runtime, {
    pairing,
    apiToken,
    nodeTokens,
    remoteTransport,
    remoteToolRouter
  });
  await app.listen({ host, port });
  console.log(`[ready] Agent Coordination Control Plane v0.4 listening on http://${host}:${port}`);
  console.log(
    `[ready] UI: http://${host}:${port}/ui | MCP: http://${host}:${port}/mcp | Remote Read-Only MCP: http://${host}:${port}/mcp/remote | Worker WS: ws://${host}:${port}/v1/nodes/connect`
  );

  const shutdown = async () => {
    runtime.scheduler.stopHeartbeatMonitor();
    await app.close();
    await transport.shutdown();
    store.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

void main();
