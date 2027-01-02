import { openConsole, type Sharing } from './console.js';
import fs from 'node:fs';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import WebSocket from 'ws';
import { AcpAdapter } from '../adapters/acp-adapter.js';
import { ClaudeCodeAdapter } from '../adapters/claude-code-adapter.js';
import { CodexAdapter } from '../adapters/codex-adapter.js';
import { FakeAdapter } from '../adapters/fake-adapter.js';
import { PiAdapter } from '../adapters/pi-adapter.js';
import type { AgentAdapter } from '../adapters/types.js';
import {
  REMOTE_TOOL_LIMITS,
  REMOTE_TOOL_PROTOCOL_VERSION,
  type RemoteToolsCapability,
  type ToolInvokeFrame
} from '../protocol/remote-tools.js';
import { LocalNodeTransport } from '../runtime/coordinator.js';
import type {
  ControlPlaneOutboundFrame,
  WorkerOutboundFrame
} from '../transport/remote-ws-transport.js';
import { LocalToolExecutor, type LocalRepoConfig } from './tool-executor.js';

export interface WorkerDaemonOptions {
  controlPlaneUrl: string;
  nodeId: string;
  apiToken?: string;
  labels?: Record<string, unknown>;
  maxSlots?: number;
  heartbeatIntervalMs?: number;
  reconnectDelayMs?: number;
  adapters?: AgentAdapter[];
  /**
   * 'tools-only' registers remoteToolsV1 with empty agents list, rejects run.dispatch,
   * and instantiates zero model adapters.
   */
  mode?: 'full' | 'tools-only';
  repos?: LocalRepoConfig[];
  maxToolConcurrency?: number;
}

/**
 * Standalone cross-device Worker Daemon.
 * Connects outbound to the Control Plane over WebSocket, registers local capabilities,
 * executes dispatched runs (in 'full' mode) or read-only remote tools (in 'tools-only' mode).
 */
export class WorkerDaemon {
  public readonly nodeId: string;
  public readonly mode: 'full' | 'tools-only';
  public readonly localTransport?: LocalNodeTransport;
  public readonly toolExecutor?: LocalToolExecutor;

  private readonly controlPlaneUrl: string;
  private readonly apiToken?: string;
  private readonly labels: Record<string, unknown>;
  private readonly maxSlots: number;
  private readonly maxToolConcurrency: number;
  private readonly heartbeatIntervalMs: number;
  private readonly reconnectDelayMs: number;
  private readonly remoteToolsCapability?: RemoteToolsCapability;

  private ws?: WebSocket;
  private connectionId?: string;
  private heartbeatTimer?: NodeJS.Timeout;
  private reconnectTimer?: NodeJS.Timeout;
  private activeRunIds = new Set<string>();
  private activeToolControllers = new Map<string, AbortController>();
  private stopped = false;

  constructor(options: WorkerDaemonOptions) {
    this.controlPlaneUrl = options.controlPlaneUrl;
    this.nodeId = options.nodeId;
    this.mode = options.mode ?? 'full';
    this.apiToken = options.apiToken;
    this.maxSlots = this.mode === 'tools-only' ? 0 : (options.maxSlots ?? 4);
    this.maxToolConcurrency =
      options.maxToolConcurrency ?? REMOTE_TOOL_LIMITS.DEFAULT_MAX_NODE_CONCURRENCY;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 5_000;
    this.reconnectDelayMs = options.reconnectDelayMs ?? 2_000;

    if (options.repos && options.repos.length > 0) {
      this.toolExecutor = new LocalToolExecutor(options.repos);
      this.remoteToolsCapability = {
        protocolVersion: REMOTE_TOOL_PROTOCOL_VERSION,
        repoIds: this.toolExecutor.getRepoIds(),
        ops: this.toolExecutor.getSupportedOps(),
        maxToolConcurrency: this.maxToolConcurrency
      };
    } else if (this.mode === 'tools-only') {
      this.toolExecutor = new LocalToolExecutor([]);
      this.remoteToolsCapability = {
        protocolVersion: REMOTE_TOOL_PROTOCOL_VERSION,
        repoIds: [],
        ops: [],
        maxToolConcurrency: this.maxToolConcurrency
      };
    }

    if (this.mode === 'full') {
      this.localTransport = new LocalNodeTransport();
      const adapters = options.adapters ?? [
        new FakeAdapter(),
        new CodexAdapter(),
        new PiAdapter(),
        new ClaudeCodeAdapter(),
        new AcpAdapter()
      ];
      for (const adapter of adapters) {
        this.localTransport.registerAdapter(adapter);
      }

      this.labels = {
        os: process.platform,
        arch: process.arch,
        hostname: os.hostname(),
        mode: 'full',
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
          this.localTransport?.releaseHandle(envelope.runId);
        }
        this.send({
          type: 'node.event',
          envelope: {
            ...envelope,
            nodeId: this.nodeId
          }
        });
      });
    } else {
      // tools-only mode: zero model adapters, empty agents array
      this.labels = {
        os: process.platform,
        arch: process.arch,
        hostname: os.hostname(),
        ...(options.labels ?? {}),
        mode: 'tools-only',
        agents: []
      };
    }
  }

  public get busy() { return this.activeRunIds.size > 0 || this.activeToolControllers.size > 0; }

  public getActiveToolCount(): number {
    return this.activeToolControllers.size;
  }

  public getConnectionId(): string | undefined {
    return this.connectionId;
  }

  public start(): Promise<void> {
    this.stopped = false;
    return new Promise((resolve, reject) => {
      this.connect(resolve, reject);
    });
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    this.abortAllActiveTools();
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
    this.connectionId = undefined;
    await this.localTransport?.shutdown();
    this.activeRunIds.clear();
  }

  private abortAllActiveTools(): void {
    for (const controller of this.activeToolControllers.values()) {
      controller.abort();
    }
    this.activeToolControllers.clear();
  }

  private connect(onInitialRegistered?: () => void, onInitialError?: (err: Error) => void): void {
    const headers: Record<string, string> = {};
    if (this.apiToken) {
      headers.authorization = `Bearer ${this.apiToken}`;
    }

    const ws = new WebSocket(this.controlPlaneUrl, {
      headers,
      maxPayload: REMOTE_TOOL_LIMITS.MAX_WS_FRAME_BYTES
    });
    this.ws = ws;
    let settled = false;

    ws.on('open', () => {
      this.send({
        type: 'node.register',
        nodeId: this.nodeId,
        labels: this.labels,
        maxSlots: this.maxSlots,
        ...(this.remoteToolsCapability ? { remoteTools: this.remoteToolsCapability } : {})
      });
    });

    ws.on('message', (raw) => {
      if (this.stopped) return;
      try {
        const frame = JSON.parse(raw.toString('utf8')) as ControlPlaneOutboundFrame;
        if (frame.type === 'node.registered') {
          this.connectionId = frame.connectionId;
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
      this.connectionId = undefined;
      this.abortAllActiveTools();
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
    if (frame.type === 'tool.invoke') {
      await this.handleToolInvoke(frame);
      return;
    }

    if (frame.type === 'tool.cancel') {
      if (this.connectionId && frame.connectionId === this.connectionId) {
        const ctrl = this.activeToolControllers.get(frame.requestId);
        ctrl?.abort();
      }
      return;
    }

    if (frame.type === 'run.dispatch') {
      if (this.mode === 'tools-only' || !this.localTransport) {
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
              errorCode: 'TOOLS_ONLY_NODE',
              message: `Worker "${this.nodeId}" is running in tools-only mode and rejects run.dispatch`
            }
          }
        });
        return;
      }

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

    if (!this.localTransport) return;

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

  private async handleToolInvoke(frame: ToolInvokeFrame): Promise<void> {
    if (!this.connectionId || frame.connectionId !== this.connectionId) {
      return;
    }

    if (!this.toolExecutor) {
      this.send({
        type: 'tool.result',
        requestId: frame.requestId,
        connectionId: frame.connectionId,
        ok: false,
        errorCode: 'TOOL_UNSUPPORTED',
        errorMessage: 'Remote tools are not enabled on this worker',
        scannedBytes: 0,
        elapsedMs: 0
      });
      return;
    }

    if (this.activeToolControllers.size >= this.maxToolConcurrency) {
      this.send({
        type: 'tool.result',
        requestId: frame.requestId,
        connectionId: frame.connectionId,
        ok: false,
        errorCode: 'CONCURRENCY_LIMIT',
        errorMessage: `Worker local tool concurrency limit reached (${this.maxToolConcurrency})`,
        scannedBytes: 0,
        elapsedMs: 0
      });
      return;
    }

    const controller = new AbortController();
    this.activeToolControllers.set(frame.requestId, controller);

    // Worker deadline is slightly shorter than control plane timeout
    const workerDeadlineMs = Math.max(250, frame.timeoutMs - 300);
    const deadlineTimer = setTimeout(() => {
      controller.abort();
    }, workerDeadlineMs);
    deadlineTimer.unref?.();

    try {
      const outcome = await this.toolExecutor.execute({
        repoId: frame.repoId,
        op: frame.op,
        args: frame.args,
        maxBytes: frame.maxBytes,
        signal: controller.signal
      });

      if (this.connectionId === frame.connectionId) {
        this.send({
          type: 'tool.result',
          requestId: frame.requestId,
          connectionId: frame.connectionId,
          ok: outcome.ok,
          data: outcome.data,
          errorCode: outcome.errorCode,
          errorMessage: outcome.errorMessage,
          scannedBytes: outcome.scannedBytes,
          elapsedMs: outcome.elapsedMs
        });
      }
    } finally {
      clearTimeout(deadlineTimer);
      this.activeToolControllers.delete(frame.requestId);
    }
  }
}

function parseCliArgs(argv: string[]): { flags: Set<string>; values: Record<string, string> } {
  const flags = new Set<string>();
  const values: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        values[key] = argv[++i];
      } else {
        flags.add(key);
      }
    }
  }
  return { flags, values };
}

// CLI entry point:
// Full worker:       npm run worker -- --control-plane ws://127.0.0.1:4600/v1/nodes/connect --node-id win-pc
// Tools-only worker: npm run worker -- --tools-only --control-plane ws://127.0.0.1:4600/v1/nodes/connect --node-id repo-b --repos-config ./repos.json
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { flags, values } = parseCliArgs(process.argv.slice(2));
  const controlPlaneUrl =
    values['control-plane'] ??
    process.env.COORD_CONTROL_PLANE_URL ??
    'ws://127.0.0.1:4600/v1/nodes/connect';
  const nodeId = values['node-id'] ?? process.env.COORD_NODE_ID ?? `worker-${os.hostname()}`;
  const apiToken = values.token ?? process.env.COORD_NODE_TOKEN ?? process.env.COORD_API_TOKEN;
  const maxSlots = Number(values['max-slots'] ?? process.env.COORD_MAX_SLOTS ?? 4);
  const maxToolConcurrency = Number(
    values['max-tool-concurrency'] ??
      process.env.COORD_MAX_TOOL_CONCURRENCY ??
      REMOTE_TOOL_LIMITS.DEFAULT_MAX_NODE_CONCURRENCY
  );
  const mode: 'full' | 'tools-only' =
    flags.has('tools-only') || process.env.COORD_WORKER_MODE === 'tools-only'
      ? 'tools-only'
      : 'full';
  const extraLabels = values.labels ? (JSON.parse(values.labels) as Record<string, unknown>) : {};

  let repos: LocalRepoConfig[] | undefined;
  if (values['repos-config']) {
    repos = JSON.parse(fs.readFileSync(values['repos-config'], 'utf8')) as LocalRepoConfig[];
  } else if (values.repos) {
    repos = JSON.parse(values.repos) as LocalRepoConfig[];
  }

  let daemon: WorkerDaemon;
  const managed = flags.has('console') || (!!process.env.NODE_EXTRA_CA_CERTS && !!process.env.COORD_NODE_TOKEN && !flags.has('no-console'));
  function prepare(sharing?: Sharing) {
    const adapters = sharing ? [new CodexAdapter(), new ClaudeCodeAdapter(), new PiAdapter(), new AcpAdapter()]
      .filter(a => sharing.agents.includes(a.name)) : undefined;
    const next = new WorkerDaemon({
      controlPlaneUrl, nodeId, apiToken, maxSlots, maxToolConcurrency, mode, adapters,
      repos: sharing ? sharing.repos.map(repo => ({
        ...repo, allowedSubdirs: repo.allowedSubdirs?.includes('.') ? [] : repo.allowedSubdirs
      })) : repos,
      labels: sharing ? { ...extraLabels, agents: sharing.agents, mode } : extraLabels
    });
    return () => {
      if (daemon) void daemon.stop();
      daemon = next;
      void next.start().then(() => console.log('[worker] Connected as ' + nodeId + ' (' + mode + ')'))
        .catch(() => console.warn('[worker] Connection unavailable, retrying'));
    };
  }
  const panel = managed ? await openConsole({
    nodeId, url: controlPlaneUrl, mode, port: Number(values['console-port'] || 4605),
    initial: repos ?? [], apply: prepare,
    status: () => ({ online: !!daemon?.getConnectionId(), busy: !!daemon?.busy })
  }) : undefined;
  prepare(panel?.state)();

  const shutdown = async () => {
    await panel?.app.close();
    await daemon.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}
