import crypto from 'node:crypto';
import type {
  NodeEventEnvelope,
  NodeTransport,
  RunExecutionSpec
} from '../adapters/types.js';
import {
  REMOTE_TOOL_LIMITS,
  REMOTE_TOOL_PROTOCOL_VERSION,
  type RemoteToolsCapability,
  type ToolCancelFrame,
  type ToolInvokeFrame,
  type ToolResultFrame
} from '../protocol/remote-tools.js';
import {
  AppError,
  type ApprovalDecision,
  type MailboxMessageRecord
} from '../protocol/types.js';
import type { CoordinationStore } from '../store/database.js';
import type { GaplessEventBus } from '../events/event-bus.js';

export type WorkerOutboundFrame =
  | {
      type: 'node.register';
      nodeId: string;
      labels: Record<string, unknown>;
      maxSlots: number;
      remoteTools?: RemoteToolsCapability;
    }
  | {
      type: 'node.heartbeat';
      nodeId: string;
      activeSlots: number;
    }
  | {
      type: 'node.event';
      envelope: NodeEventEnvelope;
    }
  | ToolResultFrame;

export type ControlPlaneOutboundFrame =
  | { type: 'node.registered'; nodeId: string; connectionId: string }
  | { type: 'run.dispatch'; spec: RunExecutionSpec }
  | { type: 'mailbox.deliver'; runId: string; message: MailboxMessageRecord }
  | { type: 'approval.respond'; runId: string; approvalId: string; decision: ApprovalDecision }
  | { type: 'run.cancel'; runId: string; gracePeriodMs: number }
  | ToolInvokeFrame
  | ToolCancelFrame;

export interface WorkerSocketLike {
  readonly readyState: number;
  readonly OPEN: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(event: 'message', listener: (raw: Buffer | ArrayBuffer | Buffer[]) => void): void;
  on(event: 'close', listener: () => void): void;
}

export interface ConnectedWorkerInfo {
  nodeId: string;
  connectionId: string;
  socket: WorkerSocketLike;
  remoteTools?: RemoteToolsCapability;
}

/**
 * Reverse-WebSocket transport for remote execution nodes (Windows / macOS / Linux workers).
 * Workers dial outbound to Control Plane so NAT/firewalls require no inbound port forwarding.
 * v0.4: tracks per-connection `connectionId`, `remoteToolsV1` capability, and `tool.invoke/result/cancel` frames.
 */
export class RemoteWsNodeTransport implements NodeTransport {
  private readonly store: CoordinationStore;
  private readonly eventBus: GaplessEventBus;
  private readonly connections = new Map<string, ConnectedWorkerInfo>();
  private eventHandler?: (envelope: NodeEventEnvelope) => void;
  private toolResultHandler?: (nodeId: string, frame: ToolResultFrame) => void;
  private disconnectHandler?: (nodeId: string, connectionId: string) => void;

  constructor(store: CoordinationStore, eventBus: GaplessEventBus) {
    this.store = store;
    this.eventBus = eventBus;
  }

  public onNodeEvent(handler: (envelope: NodeEventEnvelope) => void): void {
    this.eventHandler = handler;
  }

  public onToolResult(handler: (nodeId: string, frame: ToolResultFrame) => void): void {
    this.toolResultHandler = handler;
  }

  public onNodeDisconnected(handler: (nodeId: string, connectionId: string) => void): void {
    this.disconnectHandler = handler;
  }

  public getConnectedNodeIds(): string[] {
    return [...this.connections.keys()];
  }

  public isNodeConnected(nodeId: string): boolean {
    const info = this.connections.get(nodeId);
    return Boolean(info && info.socket.readyState === info.socket.OPEN);
  }

  public getConnectedWorker(nodeId: string): ConnectedWorkerInfo | undefined {
    const info = this.connections.get(nodeId);
    if (!info || info.socket.readyState !== info.socket.OPEN) return undefined;
    return info;
  }

  /**
   * Attaches an incoming WebSocket from a remote WorkerDaemon and wires registration,
   * heartbeats, event forwarding, remote tool frames, and disconnect reconciliation.
   * If `boundNodeId` is provided from per-node token auth, the socket may only register as that node.
   */
  public attachWorkerSocket(socket: WorkerSocketLike, boundNodeId?: string, toolsOnly = false): void {
    let registeredNodeId: string | undefined;
    let connectionId: string | undefined;

    socket.on('message', (raw) => {
      try {
        const buf = Array.isArray(raw)
          ? Buffer.concat(raw)
          : raw instanceof ArrayBuffer
            ? Buffer.from(raw)
            : raw;
        if (buf.byteLength > REMOTE_TOOL_LIMITS.MAX_WS_FRAME_BYTES) {
          socket.close(1009, 'Frame exceeds maximum size');
          return;
        }

        const frame = JSON.parse(buf.toString('utf8')) as WorkerOutboundFrame;

        if (frame.type === 'node.register') {
          const reserved = !boundNodeId && this.store.db.prepare(
            'SELECT 1 FROM paired_workers WHERE node_id = ?'
          ).get(frame.nodeId);
          if (registeredNodeId || reserved || (boundNodeId && frame.nodeId !== boundNodeId) ||
              (toolsOnly && (frame.labels.mode !== 'tools-only' || frame.maxSlots !== 0))) {
            socket.close(4003, 'Node credential mismatch');
            return;
          }

          // Reconnect invalidates any previous connection for the same nodeId
          const prev = this.connections.get(frame.nodeId);
          if (prev && prev.socket !== socket) {
            this.connections.delete(frame.nodeId);
            this.disconnectHandler?.(frame.nodeId, prev.connectionId);
            try {
              prev.socket.close(4000, 'Superseded by new worker connection');
            } catch {
              // ignore
            }
          }

          registeredNodeId = frame.nodeId;
          connectionId = `conn-${crypto.randomUUID().slice(0, 12)}`;

          const remoteTools =
            frame.remoteTools &&
            frame.remoteTools.protocolVersion === REMOTE_TOOL_PROTOCOL_VERSION
              ? frame.remoteTools
              : undefined;

          this.connections.set(frame.nodeId, {
            nodeId: frame.nodeId,
            connectionId,
            socket,
            remoteTools
          });

          const mergedLabels: Record<string, unknown> = {
            ...frame.labels,
            ...(remoteTools
              ? {
                  remoteToolsV1: true,
                  remoteToolRepos: remoteTools.repoIds,
                  remoteToolOps: remoteTools.ops,
                  maxToolConcurrency: remoteTools.maxToolConcurrency
                }
              : {})
          };

          this.store.upsertRemoteNode({
            id: frame.nodeId,
            labels: mergedLabels,
            maxSlots: frame.maxSlots,
            status: 'ONLINE'
          });
          this.sendFrame(socket, {
            type: 'node.registered',
            nodeId: frame.nodeId,
            connectionId
          });
          return;
        }

        if (!registeredNodeId || !connectionId) return;

        // Ignore frames from superseded sockets
        const active = this.connections.get(registeredNodeId);
        if (!active || active.socket !== socket || active.connectionId !== connectionId) {
          return;
        }

        if (frame.type === 'node.heartbeat') {
          if (frame.nodeId === registeredNodeId) {
            this.store.heartbeatNode(frame.nodeId, frame.activeSlots);
          }
          return;
        }

        if (frame.type === 'node.event') {
          if (toolsOnly || frame.envelope.nodeId !== registeredNodeId ||
              this.store.getRun(frame.envelope.runId)?.node_id !== registeredNodeId) return;
          this.eventHandler?.(frame.envelope);
          return;
        }

        if (frame.type === 'tool.result') {
          // Strict connectionId match: drop late frames from old connections
          if (frame.connectionId !== connectionId) return;
          this.toolResultHandler?.(registeredNodeId, frame);
        }
      } catch {
        // Ignore malformed worker frames
      }
    });

    socket.on('close', () => {
      if (!registeredNodeId || !connectionId) return;
      const active = this.connections.get(registeredNodeId);
      if (active && active.socket === socket && active.connectionId === connectionId) {
        this.connections.delete(registeredNodeId);
        this.disconnectHandler?.(registeredNodeId, connectionId);
        const { events } = this.store.reconcileOfflineNodeRuns(registeredNodeId);
        for (const ev of events) {
          this.eventBus.publish(ev);
        }
      }
    });
  }

  public sendToolInvoke(nodeId: string, frame: ToolInvokeFrame): boolean {
    const info = this.getConnectedWorker(nodeId);
    if (!info || !info.remoteTools || info.connectionId !== frame.connectionId) {
      return false;
    }
    this.sendFrame(info.socket, frame);
    return true;
  }

  public sendToolCancel(nodeId: string, frame: ToolCancelFrame): void {
    const info = this.getConnectedWorker(nodeId);
    if (!info || info.connectionId !== frame.connectionId) return;
    this.sendFrame(info.socket, frame);
  }

  public async dispatchRun(nodeId: string, spec: RunExecutionSpec): Promise<void> {
    const socket = this.requireSocket(nodeId);
    this.sendFrame(socket, { type: 'run.dispatch', spec });
  }

  public async deliverMailbox(
    nodeId: string,
    runId: string,
    message: MailboxMessageRecord
  ): Promise<void> {
    const info = this.connections.get(nodeId);
    if (!info || info.socket.readyState !== info.socket.OPEN) return;
    this.sendFrame(info.socket, { type: 'mailbox.deliver', runId, message });
  }

  public async respondApproval(
    nodeId: string,
    runId: string,
    approvalId: string,
    decision: ApprovalDecision
  ): Promise<void> {
    const info = this.connections.get(nodeId);
    if (!info || info.socket.readyState !== info.socket.OPEN) return;
    this.sendFrame(info.socket, { type: 'approval.respond', runId, approvalId, decision });
  }

  public async cancelRun(nodeId: string, runId: string, gracePeriodMs = 5000): Promise<void> {
    const info = this.connections.get(nodeId);
    if (!info || info.socket.readyState !== info.socket.OPEN) return;
    this.sendFrame(info.socket, { type: 'run.cancel', runId, gracePeriodMs });
  }

  public async shutdown(): Promise<void> {
    for (const info of this.connections.values()) {
      try {
        this.disconnectHandler?.(info.nodeId, info.connectionId);
        info.socket.close(1001, 'Control plane shutting down');
      } catch {
        // ignore
      }
    }
    this.connections.clear();
  }

  private requireSocket(nodeId: string): WorkerSocketLike {
    const info = this.connections.get(nodeId);
    if (!info || info.socket.readyState !== info.socket.OPEN) {
      throw new AppError(503, 'NODE_DISCONNECTED', `Remote node "${nodeId}" is not connected`);
    }
    return info.socket;
  }

  private sendFrame(socket: WorkerSocketLike, frame: ControlPlaneOutboundFrame): void {
    if (socket.readyState === socket.OPEN) {
      socket.send(JSON.stringify(frame));
    }
  }
}

/**
 * Hybrid NodeTransport that routes `local-worker` to LocalNodeTransport and
 * all remote node IDs to RemoteWsNodeTransport transparently.
 */
export class CompositeNodeTransport implements NodeTransport {
  public readonly local: NodeTransport;
  public readonly remote: RemoteWsNodeTransport;

  constructor(local: NodeTransport, remote: RemoteWsNodeTransport) {
    this.local = local;
    this.remote = remote;
  }

  public onNodeEvent(handler: (envelope: NodeEventEnvelope) => void): void {
    this.local.onNodeEvent(handler);
    this.remote.onNodeEvent(handler);
  }

  public async dispatchRun(nodeId: string, spec: RunExecutionSpec): Promise<void> {
    if (nodeId === 'local-worker') {
      return this.local.dispatchRun(nodeId, spec);
    }
    return this.remote.dispatchRun(nodeId, spec);
  }

  public async deliverMailbox(
    nodeId: string,
    runId: string,
    message: MailboxMessageRecord
  ): Promise<void> {
    if (nodeId === 'local-worker') {
      return this.local.deliverMailbox(nodeId, runId, message);
    }
    return this.remote.deliverMailbox(nodeId, runId, message);
  }

  public async respondApproval(
    nodeId: string,
    runId: string,
    approvalId: string,
    decision: ApprovalDecision
  ): Promise<void> {
    if (nodeId === 'local-worker') {
      return this.local.respondApproval(nodeId, runId, approvalId, decision);
    }
    return this.remote.respondApproval(nodeId, runId, approvalId, decision);
  }

  public async cancelRun(nodeId: string, runId: string, gracePeriodMs = 5000): Promise<void> {
    if (nodeId === 'local-worker') {
      return this.local.cancelRun(nodeId, runId, gracePeriodMs);
    }
    return this.remote.cancelRun(nodeId, runId, gracePeriodMs);
  }

  public async shutdown(): Promise<void> {
    await Promise.allSettled([this.local.shutdown(), this.remote.shutdown()]);
  }
}
