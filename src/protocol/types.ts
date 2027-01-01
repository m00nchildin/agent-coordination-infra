import { z } from 'zod';

export type NodeKind = 'local' | 'remote';
export type NodeStatus = 'ONLINE' | 'DRAINING' | 'OFFLINE';

export type WorkflowState = 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED' | 'HALTED';

export type TaskState =
  | 'PENDING'
  | 'READY'
  | 'RUNNING'
  | 'WAITING_APPROVAL'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'CANCELLED'
  | 'INTERRUPTED'
  | 'CIRCUIT_OPEN';

export type RunState =
  | 'QUEUED'
  | 'RUNNING'
  | 'WAITING_APPROVAL'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'CANCELLED'
  | 'INTERRUPTED';

export type MailboxKind = 'followUp' | 'steer' | 'abort';
export type MailboxState = 'PENDING' | 'LEASED' | 'ACKED' | 'DEAD';
export type ApprovalState = 'PENDING' | 'APPROVED' | 'DENIED' | 'EXPIRED';
export type ApprovalDecision = 'APPROVED' | 'DENIED';
export type LeaseMode = 'READ' | 'WRITE';

export const WS_CLOSE_BACKPRESSURE = 4008;

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
  }
}


export interface NodeRecord {
  id: string;
  kind: NodeKind;
  labels_json: string;
  status: NodeStatus;
  max_slots: number;
  active_slots: number;
  last_heartbeat_at: number;
}

export interface WorkflowRecord {
  id: string;
  goal: string;
  state: WorkflowState;
  max_depth: number;
  max_tokens: number;
  used_tokens: number;
  deadline_at: number;
  next_seq: number;
  created_at: number;
  updated_at: number;
}

export interface TaskRecord {
  id: string;
  workflow_id: string;
  parent_task_id: string | null;
  depth: number;
  agent_type: string;
  selector_json: string;
  state: TaskState;
  fencing_token: number;
  max_tokens: number;
  used_tokens: number;
  consecutive_errs: number;
  last_err_sig: string | null;
  created_at: number;
  updated_at: number;
}

export interface TaskDependencyRecord {
  task_id: string;
  depends_on_task_id: string;
}

export interface RunRecord {
  id: string;
  task_id: string;
  node_id: string;
  fencing_token: number;
  provider_session_id: string | null;
  pgid: number | null;
  worktree_path: string | null;
  base_commit: string | null;
  state: RunState;
  error_code: string | null;
  started_at: number;
  finished_at: number | null;
}

export interface MailboxMessageRecord {
  id: string;
  task_id: string;
  kind: MailboxKind;
  payload_json: string;
  coalesce_key: string | null;
  state: MailboxState;
  lease_owner: string | null;
  lease_expires_at: number | null;
  attempt: number;
  max_attempts: number;
  created_at: number;
}

export interface ApprovalRecord {
  id: string;
  task_id: string;
  run_id: string;
  action_summary: string;
  state: ApprovalState;
  expires_at: number;
  decided_at: number | null;
}

export interface ArtifactRecord {
  id: string;
  workflow_id: string;
  task_id: string;
  run_id: string;
  fencing_token: number;
  name: string;
  version: number;
  uri: string;
  sha256: string;
  created_at: number;
}

export interface ResourceLeaseRecord {
  resource_key: string;
  task_id: string;
  run_id: string;
  fencing_token: number;
  mode: LeaseMode;
  expires_at: number;
}

export interface StoredEvent {
  workflowId: string;
  seq: number;
  taskId: string | null;
  runId: string | null;
  causationId: string | null;
  type: string;
  payload: Record<string, unknown>;
  createdAt: number;
}

export interface WorkflowGraphSnapshot {
  workflow: WorkflowRecord;
  tasks: TaskRecord[];
  dependencies: TaskDependencyRecord[];
  runs: RunRecord[];
  approvals: ApprovalRecord[];
  artifacts: ArtifactRecord[];
  leases: ResourceLeaseRecord[];
  messages: MailboxMessageRecord[];
}

export const CreateWorkflowSchema = z.object({
  goal: z.string().min(1),
  maxDepth: z.number().int().min(1).max(10).default(3),
  maxTokens: z.number().int().min(1).default(500000),
  ttlMs: z.number().int().min(1000).default(30 * 60 * 1000)
});

export const CreateTaskSchema = z.object({
  workflowId: z.string().min(1),
  parentTaskId: z.string().optional(),
  agentType: z.string().min(1).default('fake'),
  prompt: z.string().min(1),
  selector: z.record(z.unknown()).default({}),
  dependsOn: z.array(z.string()).default([]),
  maxTokens: z.number().int().min(1).optional(),
  adapterConfig: z.record(z.unknown()).default({})
});

export const DispatchRunSchema = z.object({
  prompt: z.string().min(1),
  adapterConfig: z.record(z.unknown()).default({})
});

export const MailboxEnqueueSchema = z.object({
  kind: z.enum(['followUp', 'steer', 'abort']),
  payload: z.record(z.unknown()),
  coalesceKey: z.string().optional()
});

export const ApprovalDecisionSchema = z.object({
  decision: z.enum(['APPROVED', 'DENIED'])
});

export const AcquireLeaseSchema = z.object({
  resourceKey: z.string().min(1),
  taskId: z.string().min(1),
  runId: z.string().min(1),
  fencingToken: z.number().int().min(1),
  mode: z.enum(['READ', 'WRITE']),
  ttlMs: z.number().int().min(1000).max(3_600_000).default(60_000)
});

export const PublishArtifactSchema = z.object({
  taskId: z.string().min(1),
  runId: z.string().min(1),
  fencingToken: z.number().int().min(1),
  name: z.string().min(1),
  uri: z.string().min(1),
  sha256: z.string().min(1).optional(),
  content: z.string().optional()
});

export const ForkTaskSchema = z.object({
  prompt: z.string().min(1),
  forkAfterSeq: z.number().int().min(0).optional(),
  agentType: z.string().min(1).optional(),
  adapterConfig: z.record(z.unknown()).default({})
});

export const WsSubscribeSchema = z.object({
  type: z.literal('workflow.subscribe'),
  workflowId: z.string().min(1),
  afterSeq: z.number().int().min(0).default(0)
});

// ============================================================================
// v0.3 Intranet Governance: Agent Cards, Caller Budgets & Consultation
// ============================================================================

export type AgentVisibility = 'PUBLIC' | 'TEAM' | 'APPROVAL_REQUIRED';

export interface AgentCardRecord {
  id: string;
  node_id: string;
  owner_uid: string;
  team: string;
  agent_type: string;
  display_name: string;
  description: string;
  repos_json: string;
  visibility: AgentVisibility;
  read_only: number;
  max_concurrency: number;
  updated_at: number;
}

export interface CallerBudgetRecord {
  principal_id: string;
  team: string;
  daily_token_limit: number;
  used_tokens: number;
  window_date: string;
  updated_at: number;
}

export const RegisterAgentCardSchema = z.object({
  id: z.string().min(1),
  nodeId: z.string().min(1).default('local-worker'),
  ownerUid: z.string().min(1),
  team: z.string().min(1),
  agentType: z.string().min(1).default('acp'),
  displayName: z.string().min(1),
  description: z.string().min(1),
  repos: z.array(z.string()).default([]),
  visibility: z.enum(['PUBLIC', 'TEAM', 'APPROVAL_REQUIRED']).default('TEAM'),
  readOnly: z.boolean().default(true),
  maxConcurrency: z.number().int().min(1).max(64).default(4)
});

export const UpsertCallerBudgetSchema = z.object({
  principalId: z.string().min(1),
  team: z.string().min(1).default('default'),
  dailyTokenLimit: z.number().int().min(1)
});

export const ConsultAgentSchema = z.object({
  question: z.string().min(1),
  workflowId: z.string().min(1).optional(),
  callerTeam: z.string().optional(),
  adapterConfig: z.record(z.unknown()).default({})
});
