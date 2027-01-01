import type { ApprovalDecision, MailboxMessageRecord } from '../protocol/types.js';

export interface AdapterCapabilities {
  supportsNativeApproval: boolean;
  supportsSteer: boolean;
  supportsResume: boolean;
  supportsCancel: boolean;
}

export type AdapterEvent =
  | { type: 'message.delta'; text: string; tokens?: number }
  | { type: 'tool.started'; tool: string; args?: Record<string, unknown> }
  | { type: 'tool.completed'; tool: string; ok: boolean; errorSignature?: string; tokens?: number }
  | { type: 'approval.required'; approvalId: string; actionSummary: string; ttlMs?: number }
  | { type: 'completed'; summary: string; tokens?: number }
  | { type: 'failed'; errorCode: string; message: string; errorSignature?: string }
  | { type: 'cancelled'; reason: string };

export interface RunExecutionSpec {
  workflowId: string;
  taskId: string;
  runId: string;
  fencingToken: number;
  agentType: string;
  prompt: string;
  worktreePath?: string;
  baseCommit?: string;
  adapterConfig: Record<string, unknown>;
}

export interface AdapterHandle {
  runId: string;
  fencingToken: number;
  pgid?: number;
  providerSessionId?: string;
}

/**
 * Unified bidirectional AgentAdapter contract.
 * Supports capability negotiation, steering, and approval callbacks.
 */
export interface AgentAdapter {
  readonly name: string;
  readonly capabilities: AdapterCapabilities;

  start(spec: RunExecutionSpec, onEvent: (event: AdapterEvent) => void): Promise<AdapterHandle>;
  steer(handle: AdapterHandle, message: string): Promise<void>;
  respondApproval(handle: AdapterHandle, approvalId: string, decision: ApprovalDecision): Promise<void>;
  cancel(handle: AdapterHandle, gracePeriodMs?: number): Promise<void>;
  dispose(handle: AdapterHandle): Promise<void>;
}

export interface NodeEventEnvelope {
  nodeId: string;
  workflowId: string;
  taskId: string;
  runId: string;
  fencingToken: number;
  event: AdapterEvent;
}

/**
 * Clean seam between Control Plane and execution nodes.
 * v0.1 uses LocalNodeTransport; v0.2 adds RemoteWsNodeTransport without changing Control Plane core.
 */
export interface NodeTransport {
  dispatchRun(nodeId: string, spec: RunExecutionSpec): Promise<void>;
  deliverMailbox(nodeId: string, runId: string, message: MailboxMessageRecord): Promise<void>;
  respondApproval(
    nodeId: string,
    runId: string,
    approvalId: string,
    decision: ApprovalDecision
  ): Promise<void>;
  cancelRun(nodeId: string, runId: string, gracePeriodMs?: number): Promise<void>;
  onNodeEvent(handler: (envelope: NodeEventEnvelope) => void): void;
  shutdown(): Promise<void>;
}
