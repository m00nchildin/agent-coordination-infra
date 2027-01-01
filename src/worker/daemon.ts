import os from 'node:os';
import { pathToFileURL } from 'node:url';
import WebSocket from 'ws';
import { AcpAdapter } from '../adapters/acp-adapter.js';
import { ClaudeCodeAdapter } from '../adapters/claude-code-adapter.js';
import { CodexAdapter } from '../adapters/codex-adapter.js';
import { FakeAdapter } from '../adapters/fake-adapter.js';
import { PiAdapter } from '../adapters/pi-adapter.js';
import type { AgentAdapter } from '../adapters/types.js';
import { LocalNodeTransport } from '../runtime/coordinator.js';
import type {
  ControlPlaneOutboundFrame,
  WorkerOutboundFrame
} from '../transport/remote-ws-transport.js';

export interface WorkerDaemonOptions {
  controlPlaneUrl: string;
  nodeId: string;
  apiToken?: string;
  labels?: Record<string, unknown>;
  maxSlots?: number;
  heartbeatIntervalMs?: number;
  reconnectDelayMs?: number;
  adapters?: AgentAdapter[];
}

/**
 * Standalone cross-device Worker Daemon.
 * Connects outbound to the Control Plane over WebSocket, registers local capabilities,
 * executes dispatched runs locally, and streams events back with Fencing Tokens.
 */
export class WorkerDaemon {
  public readonly nodeId: string;
  public readonly localTransport: LocalNodeTransport;
  private readonly controlPlaneUrl: string;
  private readonly apiToken?: string;
  private readonly labels: Record<string, unknown>;
  private readonly maxSlots: number;
  private readonly heartbeatIntervalMs: number;
  private readonly reconnectDelayMs: number;

  private ws?: WebSocket;
  private heartbeatTimer?: NodeJS.Timeout;
  private reconnectTimer?: NodeJS.Timeout;
  private activeRunIds = new Set<string>();
  private stopped = false;

  constructor(options: WorkerDaemonOptions) {
    this.controlPlaneUrl = options.controlPlaneUrl;
    this.nodeId = options.nodeId;
    this.apiToken = options.apiToken;
    this.maxSlots = options.maxSlots ?? 4;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 5_000;
    this.reconnectDelayMs = options.reconnectDelayMs ?? 2_000;

    this.localTransport = new LocalNodeTransport();
    const adapters = options.adapters ?? [new FakeAdapter(), new CodexAdapter(), new PiAdapter(), new ClaudeCodeAdapter(), new AcpAdapter()];
    for (const adapter of adapters) {
      this.localTransport.registerAdapter(adapter);
    }

    this.labels = {
      os: process.platform,
      arch: process.arch,
      hostname: os.hostname(),
      agents: adapters.map((a) => a.name),
      ...(options.labels ?? {})
    };

    this.localTransport.onNodeEvent((envelope) => {
      if (
        envelope.event.type === 'completed' ||
        envelope.event.type === 'failed' ||
        envelope.event.type === 'cancelled'
      ) {
        this.activeRunIds.delete(envelope.runId);
        this.localTransport.releaseHandle(envelope.runId);
      }
      this.send({
        type: 'node.event',
        envelope: {
          ...envelope,
          nodeId: this.nodeId
        }
      });
    });
  }

  public start(): Promise<void> {
    this.stopped = false;
    return new Promise((resolve, reject) => {
      this.connect(resolve, reject);
    });
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    if (this.ws) {
      try {
        this.ws.close(1000, 'Worker stopping');
      } catch {
        // ignore
      }
      this.ws = undefined;
    }
    await this.localTransport.shutdown();
    this.activeRunIds.clear();
  }

  private connect(onInitialRegistered?: () => void, onInitialError?: (err: Error) => void): void {
    const headers: Record<string, string> = {};
    if (this.apiToken) {
      headers.authorization = `Bearer ${this.apiToken}`;
    }

    const ws = new WebSocket(this.controlPlaneUrl, { headers });
    this.ws = ws;
    let settled = false;

    ws.on('open', () => {
      this.send({
        type: 'node.register',
        nodeId: this.nodeId,
        labels: this.labels,
        maxSlots: this.maxSlots
      });
    });

    ws.on('message', (raw) => {
      try {
        const frame = JSON.parse(raw.toString('utf8')) as ControlPlaneOutboundFrame;
        if (frame.type === 'node.registered') {
          this.startHeartbeat();
          if (!settled) {
            settled = true;
            onInitialRegistered?.();
          }
          return;
        }
        void this.handleControlFrame(frame);
      } catch {
        // Ignore malformed control frames
      }
    });

    ws.on('error', (err) => {
      if (!settled) {
        settled = true;
        onInitialError?.(err);
      }
    });

    ws.on('close', () => {
      if (this.heartbeatTimer) {
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = undefined;
      }
      if (!this.stopped) {
        this.reconnectTimer = setTimeout(() => {
          if (!this.stopped) this.connect();
        }, this.reconnectDelayMs);
      }
    });
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = setInterval(() => {
      this.send({
        type: 'node.heartbeat',
        nodeId: this.nodeId,
        activeSlots: this.activeRunIds.size
      });
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();
  }

  private send(frame: WorkerOutboundFrame): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(frame));
    }
  }

  private async handleControlFrame(frame: ControlPlaneOutboundFrame): Promise<void> {
    if (frame.type === 'run.dispatch') {
      this.activeRunIds.add(frame.spec.runId);
      try {
        await this.localTransport.dispatchRun(this.nodeId, frame.spec);
      } catch (err) {
        this.activeRunIds.delete(frame.spec.runId);
        this.send({
          type: 'node.event',
          envelope: {
            nodeId: this.nodeId,
            workflowId: frame.spec.workflowId,
            taskId: frame.spec.taskId,
            runId: frame.spec.runId,
            fencingToken: frame.spec.fencingToken,
            event: {
              type: 'failed',
              errorCode: 'WORKER_DISPATCH_FAILED',
              message: err instanceof Error ? err.message : String(err)
            }
          }
        });
      }
      return;
    }

    if (frame.type === 'mailbox.deliver') {
      await this.localTransport.deliverMailbox(this.nodeId, frame.runId, frame.message);
      return;
    }

    if (frame.type === 'approval.respond') {
      await this.localTransport.respondApproval(
        this.nodeId,
        frame.runId,
        frame.approvalId,
        frame.decision
      );
      return;
    }

    if (frame.type === 'run.cancel') {
      this.activeRunIds.delete(frame.runId);
      await this.localTransport.cancelRun(this.nodeId, frame.runId, frame.gracePeriodMs);
    }
  }
}

function parseCliArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--') && i + 1 < argv.length) {
      out[arg.slice(2)] = argv[++i];
    }
  }
  return out;
}

// CLI entry point: `npm run worker -- --control-plane ws://127.0.0.1:4600/v1/nodes/connect --node-id win-pc`
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = parseCliArgs(process.argv.slice(2));
  const controlPlaneUrl =
    args['control-plane'] ??
    process.env.COORD_CONTROL_PLANE_URL ??
    'ws://127.0.0.1:4600/v1/nodes/connect';
  const nodeId = args['node-id'] ?? process.env.COORD_NODE_ID ?? `worker-${os.hostname()}`;
  const apiToken = args.token ?? process.env.COORD_API_TOKEN;
  const maxSlots = Number(args['max-slots'] ?? process.env.COORD_MAX_SLOTS ?? 4);
  const extraLabels = args.labels ? (JSON.parse(args.labels) as Record<string, unknown>) : {};

  const daemon = new WorkerDaemon({
    controlPlaneUrl,
    nodeId,
    apiToken,
    maxSlots,
    labels: extraLabels
  });

  void daemon.start().then(() => {
    console.log(`[worker] Connected to ${controlPlaneUrl} as "${nodeId}" (maxSlots=${maxSlots})`);
  });

  const shutdown = async () => {
    await daemon.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}
