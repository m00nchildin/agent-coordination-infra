import type {
  NodeEventEnvelope,
  NodeTransport,
  RunExecutionSpec
} from '../adapters/types.js';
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
    }
  | {
      type: 'node.heartbeat';
      nodeId: string;
      activeSlots: number;
    }
  | {
      type: 'node.event';
      envelope: NodeEventEnvelope;
    };

export type ControlPlaneOutboundFrame =
  | { type: 'node.registered'; nodeId: string }
  | { type: 'run.dispatch'; spec: RunExecutionSpec }
  | { type: 'mailbox.deliver'; runId: string; message: MailboxMessageRecord }
  | { type: 'approval.respond'; runId: string; approvalId: string; decision: ApprovalDecision }
  | { type: 'run.cancel'; runId: string; gracePeriodMs: number };

export interface WorkerSocketLike {
  readonly readyState: number;
  readonly OPEN: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(event: 'message', listener: (raw: Buffer | ArrayBuffer | Buffer[]) => void): void;
  on(event: 'close', listener: () => void): void;
}

/**
 * Reverse-WebSocket transport for remote execution nodes (Windows / macOS / Linux workers).
 * Workers dial outbound to Control Plane so NAT/firewalls require no inbound port forwarding.
 */
export class RemoteWsNodeTransport implements NodeTransport {
  private readonly store: CoordinationStore;
  private readonly eventBus: GaplessEventBus;
  private readonly sockets = new Map<string, WorkerSocketLike>();
  private eventHandler?: (envelope: NodeEventEnvelope) => void;

  constructor(store: CoordinationStore, eventBus: GaplessEventBus) {
    this.store = store;
    this.eventBus = eventBus;
  }

  public onNodeEvent(handler: (envelope: NodeEventEnvelope) => void): void {
    this.eventHandler = handler;
  }

  public getConnectedNodeIds(): string[] {
    return [...this.sockets.keys()];
  }

  public isNodeConnected(nodeId: string): boolean {
    const sock = this.sockets.get(nodeId);
    return Boolean(sock && sock.readyState === sock.OPEN);
  }

  /**
   * Attaches an incoming WebSocket from a remote WorkerDaemon and wires registration,
   * heartbeats, event forwarding, and disconnect reconciliation.
   */
  public attachWorkerSocket(socket: WorkerSocketLike): void {
    let registeredNodeId: string | undefined;

    socket.on('message', (raw) => {
      try {
        const text = Array.isArray(raw)
          ? Buffer.concat(raw).toString('utf8')
          : raw instanceof ArrayBuffer
            ? Buffer.from(raw).toString('utf8')
            : raw.toString('utf8');
        const frame = JSON.parse(text) as WorkerOutboundFrame;

        if (frame.type === 'node.register') {
          registeredNodeId = frame.nodeId;
          this.sockets.set(frame.nodeId, socket);
          this.store.upsertRemoteNode({
            id: frame.nodeId,
            labels: frame.labels,
            maxSlots: frame.maxSlots,
            status: 'ONLINE'
          });
          this.sendFrame(socket, { type: 'node.registered', nodeId: frame.nodeId });
          return;
        }

        if (frame.type === 'node.heartbeat') {
          this.store.heartbeatNode(frame.nodeId, frame.activeSlots);
          return;
        }

        if (frame.type === 'node.event') {
          this.eventHandler?.(frame.envelope);
        }
      } catch {
        // Ignore malformed worker frames
      }
    });

    socket.on('close', () => {
      if (!registeredNodeId) return;
      if (this.sockets.get(registeredNodeId) === socket) {
        this.sockets.delete(registeredNodeId);
        const { events } = this.store.reconcileOfflineNodeRuns(registeredNodeId);
        for (const ev of events) {
          this.eventBus.publish(ev);
        }
      }
    });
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
    const socket = this.sockets.get(nodeId);
    if (!socket || socket.readyState !== socket.OPEN) return;
    this.sendFrame(socket, { type: 'mailbox.deliver', runId, message });
  }

  public async respondApproval(
    nodeId: string,
    runId: string,
    approvalId: string,
    decision: ApprovalDecision
  ): Promise<void> {
    const socket = this.sockets.get(nodeId);
    if (!socket || socket.readyState !== socket.OPEN) return;
    this.sendFrame(socket, { type: 'approval.respond', runId, approvalId, decision });
  }

  public async cancelRun(nodeId: string, runId: string, gracePeriodMs = 5000): Promise<void> {
    const socket = this.sockets.get(nodeId);
    if (!socket || socket.readyState !== socket.OPEN) return;
    this.sendFrame(socket, { type: 'run.cancel', runId, gracePeriodMs });
  }

  public async shutdown(): Promise<void> {
    for (const sock of this.sockets.values()) {
      try {
        sock.close(1001, 'Control plane shutting down');
      } catch {
        // ignore
      }
    }
    this.sockets.clear();
  }

  private requireSocket(nodeId: string): WorkerSocketLike {
    const socket = this.sockets.get(nodeId);
    if (!socket || socket.readyState !== socket.OPEN) {
      throw new AppError(503, 'NODE_DISCONNECTED', `Remote node "${nodeId}" is not connected`);
    }
    return socket;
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
