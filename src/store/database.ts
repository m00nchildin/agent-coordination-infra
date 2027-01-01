import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import { SCHEMA_SQL } from './schema.js';
import {
  type AgentCardRecord,
  type AgentVisibility,
  AppError,
  type CallerBudgetRecord,
  type ApprovalDecision,
  type ApprovalRecord,
  type ArtifactRecord,
  type LeaseMode,
  type MailboxKind,
  type MailboxMessageRecord,
  type NodeRecord,
  type NodeStatus,
  type ResourceLeaseRecord,
  type RunRecord,
  type RunState,
  type StoredEvent,
  type TaskDependencyRecord,
  type TaskRecord,
  type TaskState,
  type WorkflowGraphSnapshot,
  type WorkflowRecord,
  type WorkflowState
} from '../protocol/types.js';
import {
  REMOTE_TOOL_LIMITS,
  type RemoteToolCallRecord,
  type RemoteToolCallStatus,
  type RemoteToolOp,
  type RemoteToolTargetRecord,
  type RemoteToolTokenRecord,
  type RemoteToolUsageRecord
} from '../protocol/remote-tools.js';

export interface AppendEventInput {
  workflowId: string;
  taskId?: string | null;
  runId?: string | null;
  causationId?: string | null;
  type: string;
  payload: Record<string, unknown>;
}

export interface IdempotencyResult<T> {
  deduplicated: boolean;
  statusCode: number;
  data: T;
}

export function hashRequestPayload(payload: unknown): string {
  const canonical = canonicalJson(payload);
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b)
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

export class CoordinationStore {
  public readonly db: Database.Database;

  constructor(dbPath: string) {
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    this.db.pragma('foreign_keys = ON');
    this.db.pragma('busy_timeout = 5000');
    this.db.exec(SCHEMA_SQL);
    this.ensureLocalWorkerNode();
  }

  public close(): void {
    this.db.close();
  }

  /**
   * Executes a function inside SQLite `BEGIN IMMEDIATE` to acquire write lock upfront
   * and prevent read-to-write upgrade deadlocks.
   */
  public immediateTx<T>(fn: () => T): T {
    const tx = this.db.transaction(fn);
    return tx.immediate();
  }

  public ensureLocalWorkerNode(maxSlots = 8): void {
    const now = Date.now();
    this.immediateTx(() => {
      this.db
        .prepare(
          `INSERT INTO nodes (id, kind, labels_json, status, max_slots, active_slots, last_heartbeat_at)
           VALUES ('local-worker', 'local', ?, 'ONLINE', ?, 0, ?)
           ON CONFLICT(id) DO UPDATE SET
             status = 'ONLINE',
             last_heartbeat_at = excluded.last_heartbeat_at`
        )
        .run(
          JSON.stringify({ os: process.platform, agents: ['fake', 'codex', 'pi', 'claude-code', 'acp'] }),
          maxSlots,
          now
        );
    });
  }

  /**
   * Runs a write operation guarded by (principalId, requestId) idempotency + payload hash check.
   */
  public withIdempotency<T>(
    principalId: string,
    requestId: string | undefined,
    payloadForHash: unknown,
    statusCode: number,
    work: () => T,
    ttlMs = 24 * 60 * 60 * 1000
  ): IdempotencyResult<T> {
    if (!requestId) {
      const data = this.immediateTx(work);
      return { deduplicated: false, statusCode, data };
    }

    const requestHash = hashRequestPayload(payloadForHash);
    const now = Date.now();

    return this.immediateTx(() => {
      const existing = this.db
        .prepare(
          `SELECT request_hash, status_code, response_json, expires_at
           FROM request_dedup
           WHERE principal_id = ? AND request_id = ?`
        )
        .get(principalId, requestId) as
        | { request_hash: string; status_code: number; response_json: string; expires_at: number }
        | undefined;

      if (existing && existing.expires_at > now) {
        if (existing.request_hash !== requestHash) {
          throw new AppError(
            409,
            'IDEMPOTENCY_CONFLICT',
            `Request ID "${requestId}" was reused with different parameters`
          );
        }
        return {
          deduplicated: true,
          statusCode: existing.status_code,
          data: JSON.parse(existing.response_json) as T
        };
      }

      const data = work();

      this.db
        .prepare(
          `INSERT INTO request_dedup (principal_id, request_id, request_hash, status_code, response_json, expires_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(principal_id, request_id) DO UPDATE SET
             request_hash = excluded.request_hash,
             status_code = excluded.status_code,
             response_json = excluded.response_json,
             expires_at = excluded.expires_at`
        )
        .run(principalId, requestId, requestHash, statusCode, JSON.stringify(data), now + ttlMs);

      return { deduplicated: false, statusCode, data };
    });
  }

  /**
   * Atomically increments workflow.next_seq and writes the event in the current transaction.
   */
  public appendEventInTx(input: AppendEventInput): StoredEvent {
    const now = Date.now();
    const row = this.db
      .prepare(
        `UPDATE workflows
         SET next_seq = next_seq + 1, updated_at = ?
         WHERE id = ?
         RETURNING next_seq`
      )
      .get(now, input.workflowId) as { next_seq: number } | undefined;

    if (!row) {
      throw new AppError(404, 'WORKFLOW_NOT_FOUND', `Workflow "${input.workflowId}" not found`);
    }

    const seq = row.next_seq;
    this.db
      .prepare(
        `INSERT INTO events (workflow_id, seq, task_id, run_id, causation_id, type, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.workflowId,
        seq,
        input.taskId ?? null,
        input.runId ?? null,
        input.causationId ?? null,
        input.type,
        JSON.stringify(input.payload),
        now
      );

    return {
      workflowId: input.workflowId,
      seq,
      taskId: input.taskId ?? null,
      runId: input.runId ?? null,
      causationId: input.causationId ?? null,
      type: input.type,
      payload: input.payload,
      createdAt: now
    };
  }

  public appendEvent(input: AppendEventInput): StoredEvent {
    return this.immediateTx(() => this.appendEventInTx(input));
  }

  public listEventsAfter(workflowId: string, afterSeq: number, limit = 500): StoredEvent[] {
    const rows = this.db
      .prepare(
        `SELECT workflow_id, seq, task_id, run_id, causation_id, type, payload_json, created_at
         FROM events
         WHERE workflow_id = ? AND seq > ?
         ORDER BY seq ASC
         LIMIT ?`
      )
      .all(workflowId, afterSeq, limit) as Array<{
      workflow_id: string;
      seq: number;
      task_id: string | null;
      run_id: string | null;
      causation_id: string | null;
      type: string;
      payload_json: string;
      created_at: number;
    }>;

    return rows.map((r) => ({
      workflowId: r.workflow_id,
      seq: r.seq,
      taskId: r.task_id,
      runId: r.run_id,
      causationId: r.causation_id,
      type: r.type,
      payload: JSON.parse(r.payload_json) as Record<string, unknown>,
      createdAt: r.created_at
    }));
  }

  public createWorkflowInTx(params: {
    id: string;
    goal: string;
    maxDepth: number;
    maxTokens: number;
    deadlineAt: number;
  }): { workflow: WorkflowRecord; event: StoredEvent } {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO workflows (id, goal, state, max_depth, max_tokens, used_tokens, deadline_at, next_seq, created_at, updated_at)
         VALUES (?, ?, 'RUNNING', ?, ?, 0, ?, 0, ?, ?)`
      )
      .run(params.id, params.goal, params.maxDepth, params.maxTokens, params.deadlineAt, now, now);

    const event = this.appendEventInTx({
      workflowId: params.id,
      type: 'workflow.created',
      payload: {
        goal: params.goal,
        maxDepth: params.maxDepth,
        maxTokens: params.maxTokens
      }
    });

    const workflow = this.getWorkflow(params.id)!;
    return { workflow, event };
  }

  public getWorkflow(workflowId: string): WorkflowRecord | undefined {
    return this.db.prepare(`SELECT * FROM workflows WHERE id = ?`).get(workflowId) as
      | WorkflowRecord
      | undefined;
  }

  public updateWorkflowStateInTx(
    workflowId: string,
    state: WorkflowState,
    reason?: string
  ): StoredEvent {
    const now = Date.now();
    this.db
      .prepare(`UPDATE workflows SET state = ?, updated_at = ? WHERE id = ?`)
      .run(state, now, workflowId);

    return this.appendEventInTx({
      workflowId,
      type: 'workflow.state',
      payload: { state, reason: reason ?? null }
    });
  }

  public createTaskInTx(params: {
    id: string;
    workflowId: string;
    parentTaskId?: string | null;
    agentType: string;
    selector: Record<string, unknown>;
    dependsOn: string[];
    maxTokens?: number;
  }): { task: TaskRecord; event: StoredEvent } {
    const workflow = this.getWorkflow(params.workflowId);
    if (!workflow) {
      throw new AppError(404, 'WORKFLOW_NOT_FOUND', `Workflow "${params.workflowId}" not found`);
    }
    if (workflow.state !== 'RUNNING') {
      throw new AppError(
        409,
        'WORKFLOW_NOT_RUNNING',
        `Workflow "${params.workflowId}" is in state ${workflow.state}`
      );
    }

    let depth = 0;
    let maxTokens = params.maxTokens ?? workflow.max_tokens;
    if (params.parentTaskId) {
      const parent = this.getTask(params.parentTaskId);
      if (!parent || parent.workflow_id !== params.workflowId) {
        throw new AppError(404, 'PARENT_TASK_NOT_FOUND', `Parent task "${params.parentTaskId}" not found`);
      }
      depth = parent.depth + 1;
      if (depth > workflow.max_depth) {
        throw new AppError(
          400,
          'MAX_DEPTH_EXCEEDED',
          `Task depth ${depth} exceeds workflow maxDepth ${workflow.max_depth}`
        );
      }
      const parentRemaining = Math.max(0, parent.max_tokens - parent.used_tokens);
      maxTokens = Math.min(maxTokens, parentRemaining);
    }

    const now = Date.now();
    const initialState: TaskState = params.dependsOn.length > 0 ? 'PENDING' : 'READY';

    this.db
      .prepare(
        `INSERT INTO tasks (
           id, workflow_id, parent_task_id, depth, agent_type, selector_json,
           state, fencing_token, max_tokens, used_tokens, consecutive_errs, last_err_sig,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, 0, 0, NULL, ?, ?)`
      )
      .run(
        params.id,
        params.workflowId,
        params.parentTaskId ?? null,
        depth,
        params.agentType,
        JSON.stringify(params.selector),
        initialState,
        maxTokens,
        now,
        now
      );

    for (const depId of params.dependsOn) {
      this.db
        .prepare(`INSERT INTO task_dependencies (task_id, depends_on_task_id) VALUES (?, ?)`)
        .run(params.id, depId);
    }

    const event = this.appendEventInTx({
      workflowId: params.workflowId,
      taskId: params.id,
      type: 'task.created',
      payload: {
        parentTaskId: params.parentTaskId ?? null,
        depth,
        agentType: params.agentType,
        maxTokens,
        state: initialState
      }
    });

    return { task: this.getTask(params.id)!, event };
  }

  public getTask(taskId: string): TaskRecord | undefined {
    return this.db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(taskId) as TaskRecord | undefined;
  }

  public listChildTasks(parentTaskId: string): TaskRecord[] {
    return this.db
      .prepare(`SELECT * FROM tasks WHERE parent_task_id = ?`)
      .all(parentTaskId) as TaskRecord[];
  }

  public getActiveRunForTask(taskId: string): RunRecord | undefined {
    return this.db
      .prepare(
        `SELECT * FROM runs
         WHERE task_id = ? AND state IN ('QUEUED', 'RUNNING', 'WAITING_APPROVAL')`
      )
      .get(taskId) as RunRecord | undefined;
  }

  public getRun(runId: string): RunRecord | undefined {
    return this.db.prepare(`SELECT * FROM runs WHERE id = ?`).get(runId) as RunRecord | undefined;
  }

  public countRunsForTask(taskId: string): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) as cnt FROM runs WHERE task_id = ?`)
      .get(taskId) as { cnt: number };
    return row.cnt;
  }

  /**
   * Allocates a new Fencing Token on the Task and creates a single active Run atomically.
   * Enforces single active run per task via both state check and partial unique index.
   */
  public startRunInTx(params: {
    runId: string;
    taskId: string;
    nodeId: string;
    causationId?: string;
  }): { run: RunRecord; task: TaskRecord; event: StoredEvent } {
    const task = this.getTask(params.taskId);
    if (!task) {
      throw new AppError(404, 'TASK_NOT_FOUND', `Task "${params.taskId}" not found`);
    }

    const workflow = this.getWorkflow(task.workflow_id)!;
    if (workflow.state !== 'RUNNING') {
      throw new AppError(409, 'WORKFLOW_NOT_RUNNING', `Workflow "${workflow.id}" is ${workflow.state}`);
    }

    if (task.state === 'CIRCUIT_OPEN') {
      throw new AppError(409, 'CIRCUIT_OPEN', `Task "${task.id}" circuit breaker is open`);
    }

    const active = this.getActiveRunForTask(task.id);
    if (active) {
      throw new AppError(
        409,
        'ACTIVE_RUN_EXISTS',
        `Task "${task.id}" already has an active run "${active.id}"`
      );
    }

    const now = Date.now();
    const nextToken = task.fencing_token + 1;

    this.db
      .prepare(
        `UPDATE tasks
         SET fencing_token = ?, state = 'RUNNING', updated_at = ?
         WHERE id = ?`
      )
      .run(nextToken, now, task.id);

    try {
      this.db
        .prepare(
          `INSERT INTO runs (id, task_id, node_id, fencing_token, state, started_at)
           VALUES (?, ?, ?, ?, 'RUNNING', ?)`
        )
        .run(params.runId, task.id, params.nodeId, nextToken, now);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('UNIQUE constraint failed')) {
        throw new AppError(409, 'ACTIVE_RUN_EXISTS', `Task "${task.id}" already has an active run`);
      }
      throw err;
    }

    const event = this.appendEventInTx({
      workflowId: task.workflow_id,
      taskId: task.id,
      runId: params.runId,
      causationId: params.causationId ?? null,
      type: 'run.started',
      payload: {
        nodeId: params.nodeId,
        fencingToken: nextToken
      }
    });

    return {
      run: this.getRun(params.runId)!,
      task: this.getTask(task.id)!,
      event
    };
  }

  /**
   * Conditional atomic transition guarded by Fencing Token and active Run states.
   * Returns null if the update is stale (old fencing_token or already terminated).
   */
  public transitionRunStateInTx(params: {
    runId: string;
    fencingToken: number;
    nextRunState: RunState;
    nextTaskState: TaskState;
    errorCode?: string | null;
    eventType: string;
    eventPayload?: Record<string, unknown>;
    causationId?: string | null;
  }): StoredEvent | null {
    const run = this.getRun(params.runId);
    if (!run) return null;

    const task = this.getTask(run.task_id);
    if (!task) return null;

    const now = Date.now();
    const isTerminal =
      params.nextRunState === 'SUCCEEDED' ||
      params.nextRunState === 'FAILED' ||
      params.nextRunState === 'CANCELLED' ||
      params.nextRunState === 'INTERRUPTED';

    const result = this.db
      .prepare(
        `UPDATE runs
         SET state = ?,
             error_code = COALESCE(?, error_code),
             finished_at = CASE WHEN ? = 1 THEN ? ELSE finished_at END
         WHERE id = ?
           AND fencing_token = ?
           AND state IN ('QUEUED', 'RUNNING', 'WAITING_APPROVAL')`
      )
      .run(
        params.nextRunState,
        params.errorCode ?? null,
        isTerminal ? 1 : 0,
        now,
        params.runId,
        params.fencingToken
      );

    if (result.changes === 0) {
      return null;
    }

    this.db
      .prepare(`UPDATE tasks SET state = ?, updated_at = ? WHERE id = ? AND fencing_token = ?`)
      .run(params.nextTaskState, now, task.id, params.fencingToken);

    return this.appendEventInTx({
      workflowId: task.workflow_id,
      taskId: task.id,
      runId: run.id,
      causationId: params.causationId ?? null,
      type: params.eventType,
      payload: {
        fencingToken: params.fencingToken,
        runState: params.nextRunState,
        taskState: params.nextTaskState,
        errorCode: params.errorCode ?? null,
        ...(params.eventPayload ?? {})
      }
    });
  }

  /**
   * Records token consumption on both Task and Workflow; returns whether budget was exceeded.
   */
  public recordTokenUsageInTx(
    taskId: string,
    deltaTokens: number
  ): {
    workflowUsed: number;
    workflowMax: number;
    taskUsed: number;
    taskMax: number;
    exceeded: boolean;
  } {
    const task = this.getTask(taskId);
    if (!task) {
      throw new AppError(404, 'TASK_NOT_FOUND', `Task "${taskId}" not found`);
    }
    const now = Date.now();
    this.db
      .prepare(`UPDATE tasks SET used_tokens = used_tokens + ?, updated_at = ? WHERE id = ?`)
      .run(deltaTokens, now, taskId);
    this.db
      .prepare(`UPDATE workflows SET used_tokens = used_tokens + ?, updated_at = ? WHERE id = ?`)
      .run(deltaTokens, now, task.workflow_id);

    const updatedTask = this.getTask(taskId)!;
    const updatedWf = this.getWorkflow(task.workflow_id)!;
    const exceeded =
      updatedTask.used_tokens > updatedTask.max_tokens ||
      updatedWf.used_tokens > updatedWf.max_tokens;

    return {
      workflowUsed: updatedWf.used_tokens,
      workflowMax: updatedWf.max_tokens,
      taskUsed: updatedTask.used_tokens,
      taskMax: updatedTask.max_tokens,
      exceeded
    };
  }

  /**
   * Tracks consecutive identical error signatures for loop circuit breaking.
   */
  public recordErrorSignatureInTx(
    taskId: string,
    signature: string,
    threshold: number
  ): { count: number; tripped: boolean } {
    const task = this.getTask(taskId);
    if (!task) {
      throw new AppError(404, 'TASK_NOT_FOUND', `Task "${taskId}" not found`);
    }
    const nextCount = task.last_err_sig === signature ? task.consecutive_errs + 1 : 1;
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE tasks
         SET consecutive_errs = ?, last_err_sig = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(nextCount, signature, now, taskId);

    return { count: nextCount, tripped: nextCount >= threshold };
  }

  /**
   * Enqueues a durable mailbox message. If kind='followUp' and a PENDING message with the same
   * coalesce_key exists, merges payloads into the pending message to save redundant turns.
   */
  public enqueueMailboxInTx(params: {
    id: string;
    taskId: string;
    kind: MailboxKind;
    payload: Record<string, unknown>;
    coalesceKey?: string | null;
  }): { message: MailboxMessageRecord; coalesced: boolean; event: StoredEvent } {
    const task = this.getTask(params.taskId);
    if (!task) {
      throw new AppError(404, 'TASK_NOT_FOUND', `Task "${params.taskId}" not found`);
    }

    const now = Date.now();
    if (params.kind === 'followUp' && params.coalesceKey) {
      const existing = this.db
        .prepare(
          `SELECT * FROM mailbox_messages
           WHERE task_id = ? AND kind = 'followUp' AND coalesce_key = ? AND state = 'PENDING'
           ORDER BY created_at DESC LIMIT 1`
        )
        .get(params.taskId, params.coalesceKey) as MailboxMessageRecord | undefined;

      if (existing) {
        const prevPayload = JSON.parse(existing.payload_json) as Record<string, unknown>;
        const mergedMessages = Array.isArray(prevPayload.batched)
          ? [...(prevPayload.batched as unknown[]), params.payload]
          : [prevPayload, params.payload];
        const nextPayload = { batched: mergedMessages };

        this.db
          .prepare(`UPDATE mailbox_messages SET payload_json = ? WHERE id = ?`)
          .run(JSON.stringify(nextPayload), existing.id);

        const event = this.appendEventInTx({
          workflowId: task.workflow_id,
          taskId: task.id,
          type: 'mailbox.coalesced',
          payload: {
            messageId: existing.id,
            coalesceKey: params.coalesceKey,
            batchSize: mergedMessages.length
          }
        });

        const updated = this.db
          .prepare(`SELECT * FROM mailbox_messages WHERE id = ?`)
          .get(existing.id) as MailboxMessageRecord;
        return { message: updated, coalesced: true, event };
      }
    }

    this.db
      .prepare(
        `INSERT INTO mailbox_messages (id, task_id, kind, payload_json, coalesce_key, state, created_at)
         VALUES (?, ?, ?, ?, ?, 'PENDING', ?)`
      )
      .run(
        params.id,
        params.taskId,
        params.kind,
        JSON.stringify(params.payload),
        params.coalesceKey ?? null,
        now
      );

    const event = this.appendEventInTx({
      workflowId: task.workflow_id,
      taskId: task.id,
      type: 'mailbox.enqueued',
      payload: {
        messageId: params.id,
        kind: params.kind,
        coalesceKey: params.coalesceKey ?? null
      }
    });

    const created = this.db
      .prepare(`SELECT * FROM mailbox_messages WHERE id = ?`)
      .get(params.id) as MailboxMessageRecord;

    return { message: created, coalesced: false, event };
  }

  public leasePendingMailboxInTx(
    taskId: string,
    owner: string,
    leaseTtlMs = 30_000
  ): MailboxMessageRecord | undefined {
    const now = Date.now();
    const candidate = this.db
      .prepare(
        `SELECT * FROM mailbox_messages
         WHERE task_id = ?
           AND (state = 'PENDING' OR (state = 'LEASED' AND lease_expires_at <= ?))
         ORDER BY created_at ASC
         LIMIT 1`
      )
      .get(taskId, now) as MailboxMessageRecord | undefined;

    if (!candidate) return undefined;

    if (candidate.attempt >= candidate.max_attempts) {
      this.db
        .prepare(`UPDATE mailbox_messages SET state = 'DEAD' WHERE id = ?`)
        .run(candidate.id);
      return undefined;
    }

    this.db
      .prepare(
        `UPDATE mailbox_messages
         SET state = 'LEASED', lease_owner = ?, lease_expires_at = ?, attempt = attempt + 1
         WHERE id = ?`
      )
      .run(owner, now + leaseTtlMs, candidate.id);

    return this.db
      .prepare(`SELECT * FROM mailbox_messages WHERE id = ?`)
      .get(candidate.id) as MailboxMessageRecord;
  }

  public ackMailboxInTx(messageId: string): void {
    this.db
      .prepare(`UPDATE mailbox_messages SET state = 'ACKED' WHERE id = ?`)
      .run(messageId);
  }

  public createApprovalInTx(params: {
    id: string;
    taskId: string;
    runId: string;
    actionSummary: string;
    expiresAt: number;
  }): { approval: ApprovalRecord; event: StoredEvent } {
    const task = this.getTask(params.taskId);
    if (!task) {
      throw new AppError(404, 'TASK_NOT_FOUND', `Task "${params.taskId}" not found`);
    }

    this.db
      .prepare(
        `INSERT INTO approvals (id, task_id, run_id, action_summary, state, expires_at)
         VALUES (?, ?, ?, ?, 'PENDING', ?)`
      )
      .run(params.id, params.taskId, params.runId, params.actionSummary, params.expiresAt);

    const event = this.appendEventInTx({
      workflowId: task.workflow_id,
      taskId: params.taskId,
      runId: params.runId,
      type: 'approval.requested',
      payload: {
        approvalId: params.id,
        actionSummary: params.actionSummary,
        expiresAt: params.expiresAt
      }
    });

    const approval = this.db
      .prepare(`SELECT * FROM approvals WHERE id = ?`)
      .get(params.id) as ApprovalRecord;

    return { approval, event };
  }

  /**
   * Atomically resolves a PENDING approval exactly once. Rejects expired or already decided approvals.
   */
  public decideApprovalInTx(
    approvalId: string,
    decision: ApprovalDecision
  ): { approval: ApprovalRecord; event: StoredEvent } {
    const existing = this.db
      .prepare(`SELECT * FROM approvals WHERE id = ?`)
      .get(approvalId) as ApprovalRecord | undefined;

    if (!existing) {
      throw new AppError(404, 'APPROVAL_NOT_FOUND', `Approval "${approvalId}" not found`);
    }

    const now = Date.now();
    if (existing.state !== 'PENDING') {
      throw new AppError(
        409,
        'APPROVAL_ALREADY_DECIDED',
        `Approval "${approvalId}" is already in state ${existing.state}`
      );
    }

    if (existing.expires_at <= now) {
      this.db
        .prepare(`UPDATE approvals SET state = 'EXPIRED', decided_at = ? WHERE id = ? AND state = 'PENDING'`)
        .run(now, approvalId);
      throw new AppError(409, 'APPROVAL_EXPIRED', `Approval "${approvalId}" has expired`);
    }

    const res = this.db
      .prepare(
        `UPDATE approvals
         SET state = ?, decided_at = ?
         WHERE id = ? AND state = 'PENDING'`
      )
      .run(decision, now, approvalId);

    if (res.changes !== 1) {
      throw new AppError(409, 'APPROVAL_ALREADY_DECIDED', `Approval "${approvalId}" already resolved`);
    }

    const task = this.getTask(existing.task_id)!;
    const event = this.appendEventInTx({
      workflowId: task.workflow_id,
      taskId: existing.task_id,
      runId: existing.run_id,
      type: 'approval.resolved',
      payload: {
        approvalId,
        decision
      }
    });

    const updated = this.db
      .prepare(`SELECT * FROM approvals WHERE id = ?`)
      .get(approvalId) as ApprovalRecord;

    return { approval: updated, event };
  }

  /**
   * Startup crash reconciliation: marks any stale active runs left over from a previous crash
   * as INTERRUPTED instead of blindly replaying side effects.
   */
  public reconcileInterruptedRuns(): { reconciledRunIds: string[]; events: StoredEvent[] } {
    return this.immediateTx(() => {
      const staleRuns = this.db
        .prepare(
          `SELECT * FROM runs WHERE state IN ('QUEUED', 'RUNNING', 'WAITING_APPROVAL')`
        )
        .all() as RunRecord[];

      const reconciledRunIds: string[] = [];
      const events: StoredEvent[] = [];

      for (const run of staleRuns) {
        const ev = this.transitionRunStateInTx({
          runId: run.id,
          fencingToken: run.fencing_token,
          nextRunState: 'INTERRUPTED',
          nextTaskState: 'INTERRUPTED',
          errorCode: 'WORKER_CRASH_RECONCILED',
          eventType: 'run.interrupted',
          eventPayload: { reason: 'Recovered stale active run on startup' }
        });
        if (ev) {
          reconciledRunIds.push(run.id);
          events.push(ev);
        }
      }

      return { reconciledRunIds, events };
    });
  }

  // =========================================================================
  // Phase 2-4 Extensions: Inspection, Run Metadata, DAG Progression,
  // Artifact Blackboard, and Resource Lease Arbitration
  // =========================================================================

  public listWorkflows(limit = 50): WorkflowRecord[] {
    return this.db
      .prepare(`SELECT * FROM workflows ORDER BY created_at DESC LIMIT ?`)
      .all(limit) as WorkflowRecord[];
  }

  public listTasksForWorkflow(workflowId: string): TaskRecord[] {
    return this.db
      .prepare(`SELECT * FROM tasks WHERE workflow_id = ? ORDER BY created_at ASC`)
      .all(workflowId) as TaskRecord[];
  }

  public listDependenciesForWorkflow(workflowId: string): TaskDependencyRecord[] {
    return this.db
      .prepare(
        `SELECT td.task_id, td.depends_on_task_id
         FROM task_dependencies td
         INNER JOIN tasks t ON t.id = td.task_id
         WHERE t.workflow_id = ?`
      )
      .all(workflowId) as TaskDependencyRecord[];
  }

  public listRunsForWorkflow(workflowId: string): RunRecord[] {
    return this.db
      .prepare(
        `SELECT r.*
         FROM runs r
         INNER JOIN tasks t ON t.id = r.task_id
         WHERE t.workflow_id = ?
         ORDER BY r.started_at ASC`
      )
      .all(workflowId) as RunRecord[];
  }

  public listApprovalsForWorkflow(workflowId: string): ApprovalRecord[] {
    return this.db
      .prepare(
        `SELECT a.*
         FROM approvals a
         INNER JOIN tasks t ON t.id = a.task_id
         WHERE t.workflow_id = ?
         ORDER BY a.expires_at ASC`
      )
      .all(workflowId) as ApprovalRecord[];
  }

  public updateRunExecutionMetadata(
    runId: string,
    meta: {
      pgid?: number | null;
      providerSessionId?: string | null;
      worktreePath?: string | null;
      baseCommit?: string | null;
    }
  ): void {
    this.immediateTx(() => {
      this.db
        .prepare(
          `UPDATE runs
           SET pgid = COALESCE(?, pgid),
               provider_session_id = COALESCE(?, provider_session_id),
               worktree_path = COALESCE(?, worktree_path),
               base_commit = COALESCE(?, base_commit)
           WHERE id = ?`
        )
        .run(
          meta.pgid ?? null,
          meta.providerSessionId ?? null,
          meta.worktreePath ?? null,
          meta.baseCommit ?? null,
          runId
        );
    });
  }

  /**
   * Finds PENDING downstream tasks whose dependencies have all SUCCEEDED and transitions them to READY.
   */
  public unlockDependentTasksInTx(completedTaskId: string): {
    readyTasks: TaskRecord[];
    events: StoredEvent[];
  } {
    const dependents = this.db
      .prepare(
        `SELECT DISTINCT t.*
         FROM task_dependencies td
         INNER JOIN tasks t ON t.id = td.task_id
         WHERE td.depends_on_task_id = ? AND t.state = 'PENDING'`
      )
      .all(completedTaskId) as TaskRecord[];

    const readyTasks: TaskRecord[] = [];
    const events: StoredEvent[] = [];
    const now = Date.now();

    for (const depTask of dependents) {
      const remaining = this.db
        .prepare(
          `SELECT COUNT(*) as cnt
           FROM task_dependencies td
           INNER JOIN tasks upstream ON upstream.id = td.depends_on_task_id
           WHERE td.task_id = ? AND upstream.state != 'SUCCEEDED'`
        )
        .get(depTask.id) as { cnt: number };

      if (remaining.cnt === 0) {
        this.db
          .prepare(`UPDATE tasks SET state = 'READY', updated_at = ? WHERE id = ? AND state = 'PENDING'`)
          .run(now, depTask.id);
        const updated = this.getTask(depTask.id)!;
        readyTasks.push(updated);
        events.push(
          this.appendEventInTx({
            workflowId: updated.workflow_id,
            taskId: updated.id,
            type: 'task.ready',
            payload: { unlockedByTaskId: completedTaskId }
          })
        );
      }
    }

    return { readyTasks, events };
  }

  // ---- Artifact Blackboard ----

  public publishArtifactInTx(params: {
    id: string;
    workflowId: string;
    taskId: string;
    runId: string;
    fencingToken: number;
    name: string;
    uri: string;
    sha256: string;
  }): { artifact: ArtifactRecord; event: StoredEvent } {
    const run = this.getRun(params.runId);
    if (!run || run.task_id !== params.taskId) {
      throw new AppError(404, 'RUN_NOT_FOUND', `Run "${params.runId}" not found for task "${params.taskId}"`);
    }
    if (run.fencing_token !== params.fencingToken) {
      throw new AppError(
        409,
        'STALE_FENCING_TOKEN',
        `Fencing token ${params.fencingToken} does not match run token ${run.fencing_token}`
      );
    }

    const row = this.db
      .prepare(
        `SELECT COALESCE(MAX(version), 0) as max_ver
         FROM artifacts
         WHERE workflow_id = ? AND name = ?`
      )
      .get(params.workflowId, params.name) as { max_ver: number };
    const nextVersion = row.max_ver + 1;
    const now = Date.now();

    this.db
      .prepare(
        `INSERT INTO artifacts (id, workflow_id, task_id, run_id, fencing_token, name, version, uri, sha256, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        params.id,
        params.workflowId,
        params.taskId,
        params.runId,
        params.fencingToken,
        params.name,
        nextVersion,
        params.uri,
        params.sha256,
        now
      );

    const event = this.appendEventInTx({
      workflowId: params.workflowId,
      taskId: params.taskId,
      runId: params.runId,
      type: 'artifact.published',
      payload: {
        artifactId: params.id,
        name: params.name,
        version: nextVersion,
        uri: params.uri,
        sha256: params.sha256
      }
    });

    const artifact = this.db
      .prepare(`SELECT * FROM artifacts WHERE id = ?`)
      .get(params.id) as ArtifactRecord;

    return { artifact, event };
  }

  public listArtifacts(workflowId: string): ArtifactRecord[] {
    return this.db
      .prepare(`SELECT * FROM artifacts WHERE workflow_id = ? ORDER BY created_at ASC, version ASC`)
      .all(workflowId) as ArtifactRecord[];
  }

  public getArtifact(artifactId: string): ArtifactRecord | undefined {
    return this.db
      .prepare(`SELECT * FROM artifacts WHERE id = ?`)
      .get(artifactId) as ArtifactRecord | undefined;
  }

  // ---- Resource Lease Arbitration ----

  private normalizeResourceKey(raw: string): string {
    return raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  }

  private keysOverlap(a: string, b: string): boolean {
    if (a === b) return true;
    return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
  }

  public pruneExpiredLeasesInTx(now = Date.now()): number {
    const res = this.db
      .prepare(`DELETE FROM resource_leases WHERE expires_at <= ?`)
      .run(now);
    return res.changes;
  }

  public listActiveResourceLeases(workflowId?: string): ResourceLeaseRecord[] {
    const now = Date.now();
    if (workflowId) {
      return this.db
        .prepare(
          `SELECT rl.*
           FROM resource_leases rl
           INNER JOIN tasks t ON t.id = rl.task_id
           WHERE t.workflow_id = ? AND rl.expires_at > ?
           ORDER BY rl.resource_key ASC`
        )
        .all(workflowId, now) as ResourceLeaseRecord[];
    }
    return this.db
      .prepare(`SELECT * FROM resource_leases WHERE expires_at > ? ORDER BY resource_key ASC`)
      .all(now) as ResourceLeaseRecord[];
  }

  public acquireResourceLeaseInTx(params: {
    resourceKey: string;
    taskId: string;
    runId: string;
    fencingToken: number;
    mode: LeaseMode;
    ttlMs: number;
  }): { lease: ResourceLeaseRecord; event: StoredEvent } {
    const now = Date.now();
    this.pruneExpiredLeasesInTx(now);

    const task = this.getTask(params.taskId);
    if (!task) {
      throw new AppError(404, 'TASK_NOT_FOUND', `Task "${params.taskId}" not found`);
    }
    const run = this.getRun(params.runId);
    if (!run || run.task_id !== params.taskId) {
      throw new AppError(404, 'RUN_NOT_FOUND', `Run "${params.runId}" not found`);
    }
    if (run.fencing_token !== params.fencingToken) {
      throw new AppError(409, 'STALE_FENCING_TOKEN', `Stale fencing token for run "${params.runId}"`);
    }

    const normalizedKey = this.normalizeResourceKey(params.resourceKey);
    const activeLeases = this.db
      .prepare(`SELECT * FROM resource_leases WHERE expires_at > ?`)
      .all(now) as ResourceLeaseRecord[];

    for (const existing of activeLeases) {
      if (existing.run_id === params.runId) continue;
      if (!this.keysOverlap(normalizedKey, existing.resource_key)) continue;

      const conflicts = params.mode === 'WRITE' || existing.mode === 'WRITE';
      if (conflicts) {
        throw new AppError(
          409,
          'RESOURCE_LEASE_CONFLICT',
          `Resource "${normalizedKey}" (${params.mode}) conflicts with active ${existing.mode} lease on "${existing.resource_key}" held by run "${existing.run_id}"`
        );
      }
    }

    const expiresAt = now + params.ttlMs;
    this.db
      .prepare(
        `INSERT INTO resource_leases (resource_key, task_id, run_id, fencing_token, mode, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(resource_key) DO UPDATE SET
           task_id = excluded.task_id,
           run_id = excluded.run_id,
           fencing_token = excluded.fencing_token,
           mode = excluded.mode,
           expires_at = excluded.expires_at`
      )
      .run(normalizedKey, params.taskId, params.runId, params.fencingToken, params.mode, expiresAt);

    const event = this.appendEventInTx({
      workflowId: task.workflow_id,
      taskId: params.taskId,
      runId: params.runId,
      type: 'lease.acquired',
      payload: {
        resourceKey: normalizedKey,
        mode: params.mode,
        expiresAt
      }
    });

    const lease = this.db
      .prepare(`SELECT * FROM resource_leases WHERE resource_key = ?`)
      .get(normalizedKey) as ResourceLeaseRecord;

    return { lease, event };
  }

  public releaseResourceLeaseInTx(resourceKey: string, runId?: string): boolean {
    const normalizedKey = this.normalizeResourceKey(resourceKey);
    const res = runId
      ? this.db
          .prepare(`DELETE FROM resource_leases WHERE resource_key = ? AND run_id = ?`)
          .run(normalizedKey, runId)
      : this.db
          .prepare(`DELETE FROM resource_leases WHERE resource_key = ?`)
          .run(normalizedKey);
    return res.changes > 0;
  }

  public releaseResourceLeasesForRunInTx(runId: string): number {
    const res = this.db
      .prepare(`DELETE FROM resource_leases WHERE run_id = ?`)
      .run(runId);
    return res.changes;
  }

  public findConflictingLeases(runId: string, resourcePaths: string[]): ResourceLeaseRecord[] {
    const now = Date.now();
    const active = this.db
      .prepare(`SELECT * FROM resource_leases WHERE expires_at > ? AND run_id != ?`)
      .all(now, runId) as ResourceLeaseRecord[];

    const normalizedPaths = resourcePaths.map((p) => this.normalizeResourceKey(p));
    return active.filter((lease) =>
      normalizedPaths.some((p) => this.keysOverlap(p, lease.resource_key))
    );
  }

  public listMailboxMessagesForWorkflow(workflowId: string): MailboxMessageRecord[] {
    return this.db
      .prepare(
        `SELECT m.* FROM mailbox_messages m
         INNER JOIN tasks t ON m.task_id = t.id
         WHERE t.workflow_id = ?
         ORDER BY m.created_at ASC`
      )
      .all(workflowId) as MailboxMessageRecord[];
  }

  public getWorkflowGraph(workflowId: string): WorkflowGraphSnapshot | undefined {
    const workflow = this.getWorkflow(workflowId);
    if (!workflow) return undefined;
    return {
      workflow,
      tasks: this.listTasksForWorkflow(workflowId),
      dependencies: this.listDependenciesForWorkflow(workflowId),
      runs: this.listRunsForWorkflow(workflowId),
      approvals: this.listApprovalsForWorkflow(workflowId),
      artifacts: this.listArtifacts(workflowId),
      leases: this.listActiveResourceLeases(workflowId),
      messages: this.listMailboxMessagesForWorkflow(workflowId)
    };
  }

  // =========================================================================
  // v0.2 Cross-Device Extensions: Remote Nodes, Slots & Offline Reconciliation
  // =========================================================================

  public listNodes(): NodeRecord[] {
    return this.db
      .prepare(`SELECT * FROM nodes ORDER BY kind ASC, id ASC`)
      .all() as NodeRecord[];
  }

  public getNode(nodeId: string): NodeRecord | undefined {
    return this.db
      .prepare(`SELECT * FROM nodes WHERE id = ?`)
      .get(nodeId) as NodeRecord | undefined;
  }

  public upsertRemoteNode(params: {
    id: string;
    labels: Record<string, unknown>;
    maxSlots: number;
    status?: NodeStatus;
  }): NodeRecord {
    const now = Date.now();
    const status = params.status ?? 'ONLINE';
    this.immediateTx(() => {
      this.db
        .prepare(
          `INSERT INTO nodes (id, kind, labels_json, status, max_slots, active_slots, last_heartbeat_at)
           VALUES (?, 'remote', ?, ?, ?, 0, ?)
           ON CONFLICT(id) DO UPDATE SET
             labels_json = excluded.labels_json,
             status = excluded.status,
             max_slots = excluded.max_slots,
             last_heartbeat_at = excluded.last_heartbeat_at`
        )
        .run(params.id, JSON.stringify(params.labels), status, params.maxSlots, now);
    });
    return this.getNode(params.id)!;
  }

  public heartbeatNode(nodeId: string, activeSlots?: number): void {
    const now = Date.now();
    this.immediateTx(() => {
      if (typeof activeSlots === 'number') {
        this.db
          .prepare(
            `UPDATE nodes
             SET last_heartbeat_at = ?, active_slots = ?, status = 'ONLINE'
             WHERE id = ?`
          )
          .run(now, activeSlots, nodeId);
      } else {
        this.db
          .prepare(`UPDATE nodes SET last_heartbeat_at = ?, status = 'ONLINE' WHERE id = ?`)
          .run(now, nodeId);
      }
    });
  }

  public markNodeOffline(nodeId: string): void {
    this.immediateTx(() => {
      this.db
        .prepare(`UPDATE nodes SET status = 'OFFLINE', active_slots = 0 WHERE id = ?`)
        .run(nodeId);
    });
  }

  public adjustNodeActiveSlotsInTx(nodeId: string, delta: number): void {
    this.db
      .prepare(
        `UPDATE nodes
         SET active_slots = MAX(0, active_slots + ?)
         WHERE id = ?`
      )
      .run(delta, nodeId);
  }

  /**
   * Marks an offline/disconnected remote node's stale active runs as INTERRUPTED
   * and releases their resource leases.
   */
  public reconcileOfflineNodeRuns(nodeId: string): { reconciledRunIds: string[]; events: StoredEvent[] } {
    return this.immediateTx(() => {
      this.db
        .prepare(`UPDATE nodes SET status = 'OFFLINE', active_slots = 0 WHERE id = ?`)
        .run(nodeId);

      const staleRuns = this.db
        .prepare(
          `SELECT * FROM runs
           WHERE node_id = ? AND state IN ('QUEUED', 'RUNNING', 'WAITING_APPROVAL')`
        )
        .all(nodeId) as RunRecord[];

      const reconciledRunIds: string[] = [];
      const events: StoredEvent[] = [];

      for (const run of staleRuns) {
        const ev = this.transitionRunStateInTx({
          runId: run.id,
          fencingToken: run.fencing_token,
          nextRunState: 'INTERRUPTED',
          nextTaskState: 'INTERRUPTED',
          errorCode: 'NODE_OFFLINE_RECONCILED',
          eventType: 'run.interrupted',
          eventPayload: { reason: `Node "${nodeId}" went offline`, nodeId }
        });
        if (ev) {
          this.releaseResourceLeasesForRunInTx(run.id);
          reconciledRunIds.push(run.id);
          events.push(ev);
        }
      }

      return { reconciledRunIds, events };
    });
  }

  // =========================================================================
  // v0.3 Intranet Governance: Agent Cards & Caller Budgets
  // =========================================================================

  public upsertAgentCard(params: {
    id: string;
    nodeId: string;
    ownerUid: string;
    team: string;
    agentType: string;
    displayName: string;
    description: string;
    repos: string[];
    visibility: AgentVisibility;
    readOnly: boolean;
    maxConcurrency: number;
  }): AgentCardRecord {
    const now = Date.now();
    this.immediateTx(() => {
      this.db
        .prepare(
          `INSERT INTO agent_cards (
            id, node_id, owner_uid, team, agent_type, display_name, description,
            repos_json, visibility, read_only, max_concurrency, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            node_id = excluded.node_id,
            owner_uid = excluded.owner_uid,
            team = excluded.team,
            agent_type = excluded.agent_type,
            display_name = excluded.display_name,
            description = excluded.description,
            repos_json = excluded.repos_json,
            visibility = excluded.visibility,
            read_only = excluded.read_only,
            max_concurrency = excluded.max_concurrency,
            updated_at = excluded.updated_at`
        )
        .run(
          params.id,
          params.nodeId,
          params.ownerUid,
          params.team,
          params.agentType,
          params.displayName,
          params.description,
          JSON.stringify(params.repos),
          params.visibility,
          params.readOnly ? 1 : 0,
          params.maxConcurrency,
          now
        );
    });
    return this.getAgentCard(params.id)!;
  }

  public getAgentCard(id: string): AgentCardRecord | undefined {
    return this.db
      .prepare(`SELECT * FROM agent_cards WHERE id = ?`)
      .get(id) as AgentCardRecord | undefined;
  }

  public listAgentCards(filter?: {
    team?: string;
    nodeId?: string;
    query?: string;
  }): AgentCardRecord[] {
    let rows = this.db
      .prepare(`SELECT * FROM agent_cards ORDER BY team ASC, id ASC`)
      .all() as AgentCardRecord[];
    if (filter?.team) {
      const t = filter.team.toLowerCase();
      rows = rows.filter((r) => r.team.toLowerCase() === t);
    }
    if (filter?.nodeId) {
      rows = rows.filter((r) => r.node_id === filter.nodeId);
    }
    if (filter?.query) {
      const q = filter.query.toLowerCase();
      rows = rows.filter(
        (r) =>
          r.id.toLowerCase().includes(q) ||
          r.display_name.toLowerCase().includes(q) ||
          r.description.toLowerCase().includes(q) ||
          r.team.toLowerCase().includes(q) ||
          r.repos_json.toLowerCase().includes(q)
      );
    }
    return rows;
  }

  public deleteAgentCard(id: string): boolean {
    const res = this.db.prepare(`DELETE FROM agent_cards WHERE id = ?`).run(id);
    return res.changes > 0;
  }

  private todayDateStr(): string {
    return new Date().toISOString().slice(0, 10);
  }

  public upsertCallerBudget(params: {
    principalId: string;
    team: string;
    dailyTokenLimit: number;
  }): CallerBudgetRecord {
    const now = Date.now();
    const today = this.todayDateStr();
    this.immediateTx(() => {
      this.db
        .prepare(
          `INSERT INTO caller_budgets (principal_id, team, daily_token_limit, used_tokens, window_date, updated_at)
           VALUES (?, ?, ?, 0, ?, ?)
           ON CONFLICT(principal_id) DO UPDATE SET
             team = excluded.team,
             daily_token_limit = excluded.daily_token_limit,
             used_tokens = CASE WHEN caller_budgets.window_date = excluded.window_date THEN caller_budgets.used_tokens ELSE 0 END,
             window_date = excluded.window_date,
             updated_at = excluded.updated_at`
        )
        .run(params.principalId, params.team, params.dailyTokenLimit, today, now);
    });
    return this.getCallerBudget(params.principalId)!;
  }

  public getCallerBudget(principalId: string): CallerBudgetRecord | undefined {
    const row = this.db
      .prepare(`SELECT * FROM caller_budgets WHERE principal_id = ?`)
      .get(principalId) as CallerBudgetRecord | undefined;
    if (!row) return undefined;
    const today = this.todayDateStr();
    if (row.window_date !== today) {
      this.immediateTx(() => {
        this.db
          .prepare(`UPDATE caller_budgets SET used_tokens = 0, window_date = ?, updated_at = ? WHERE principal_id = ?`)
          .run(today, Date.now(), principalId);
      });
      return { ...row, used_tokens: 0, window_date: today };
    }
    return row;
  }

  public consumeCallerBudget(principalId: string, tokens: number): CallerBudgetRecord | undefined {
    if (tokens <= 0) return this.getCallerBudget(principalId);
    const existing = this.getCallerBudget(principalId);
    if (!existing) return undefined;
    const now = Date.now();
    this.immediateTx(() => {
      this.db
        .prepare(`UPDATE caller_budgets SET used_tokens = used_tokens + ?, updated_at = ? WHERE principal_id = ?`)
        .run(tokens, now, principalId);
    });
    return this.getCallerBudget(principalId);
  }


  // =========================================================================
  // v0.4 Remote Read-Only MCP Tools: Targets, Client Tokens, Quotas & Audit
  // =========================================================================

  public upsertRemoteToolTarget(params: {
    id: string;
    nodeId: string;
    repoId: string;
    ownerUid: string;
    description: string;
    allowedPrincipals: string[];
    allowedTeams: string[];
    allowedOps: RemoteToolOp[];
    allowExternalModel: boolean;
    enabled: boolean;
    expiresAt?: number | null;
    maxBytesPerCall: number;
  }): RemoteToolTargetRecord {
    const now = Date.now();
    this.immediateTx(() => {
      this.db
        .prepare(
          `INSERT INTO remote_tool_targets (
            id, node_id, repo_id, owner_uid, description,
            allowed_principals_json, allowed_teams_json, allowed_ops_json,
            allow_external_model, enabled, expires_at, policy_version, max_bytes_per_call, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            node_id = excluded.node_id,
            repo_id = excluded.repo_id,
            owner_uid = excluded.owner_uid,
            description = excluded.description,
            allowed_principals_json = excluded.allowed_principals_json,
            allowed_teams_json = excluded.allowed_teams_json,
            allowed_ops_json = excluded.allowed_ops_json,
            allow_external_model = excluded.allow_external_model,
            enabled = excluded.enabled,
            expires_at = excluded.expires_at,
            policy_version = remote_tool_targets.policy_version + 1,
            max_bytes_per_call = excluded.max_bytes_per_call,
            updated_at = excluded.updated_at`
        )
        .run(
          params.id,
          params.nodeId,
          params.repoId,
          params.ownerUid,
          params.description,
          JSON.stringify(params.allowedPrincipals),
          JSON.stringify(params.allowedTeams),
          JSON.stringify(params.allowedOps),
          params.allowExternalModel ? 1 : 0,
          params.enabled ? 1 : 0,
          params.expiresAt ?? null,
          params.maxBytesPerCall,
          now
        );
    });
    return this.getRemoteToolTarget(params.id)!;
  }

  public getRemoteToolTarget(id: string): RemoteToolTargetRecord | undefined {
    return this.db
      .prepare(`SELECT * FROM remote_tool_targets WHERE id = ?`)
      .get(id) as RemoteToolTargetRecord | undefined;
  }

  public listRemoteToolTargets(filter?: { nodeId?: string }): RemoteToolTargetRecord[] {
    if (filter?.nodeId) {
      return this.db
        .prepare(`SELECT * FROM remote_tool_targets WHERE node_id = ? ORDER BY id ASC`)
        .all(filter.nodeId) as RemoteToolTargetRecord[];
    }
    return this.db
      .prepare(`SELECT * FROM remote_tool_targets ORDER BY id ASC`)
      .all() as RemoteToolTargetRecord[];
  }

  public disableRemoteToolTarget(id: string): boolean {
    const now = Date.now();
    const res = this.immediateTx(() =>
      this.db
        .prepare(
          `UPDATE remote_tool_targets
           SET enabled = 0, policy_version = policy_version + 1, updated_at = ?
           WHERE id = ?`
        )
        .run(now, id)
    );
    return res.changes > 0;
  }

  public issueRemoteToolToken(params: {
    principalId: string;
    team: string;
    ttlMs: number;
  }): { record: RemoteToolTokenRecord; token: string } {
    const id = `rtok-${crypto.randomUUID().slice(0, 12)}`;
    const token = `aci_rt_${crypto.randomBytes(24).toString('base64url')}`;
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const now = Date.now();
    const expiresAt = now + params.ttlMs;

    this.immediateTx(() => {
      this.db
        .prepare(
          `INSERT INTO remote_tool_tokens (id, token_hash, principal_id, team, expires_at, revoked_at, created_at)
           VALUES (?, ?, ?, ?, ?, NULL, ?)`
        )
        .run(id, tokenHash, params.principalId, params.team, expiresAt, now);
    });

    const record = this.db
      .prepare(`SELECT * FROM remote_tool_tokens WHERE id = ?`)
      .get(id) as RemoteToolTokenRecord;
    return { record, token };
  }

  public verifyRemoteToolToken(rawToken: string, now = Date.now()): RemoteToolTokenRecord | undefined {
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    const row = this.db
      .prepare(`SELECT * FROM remote_tool_tokens WHERE token_hash = ?`)
      .get(tokenHash) as RemoteToolTokenRecord | undefined;
    if (!row) return undefined;
    if (row.revoked_at !== null) return undefined;
    if (row.expires_at <= now) return undefined;
    return row;
  }

  public revokeRemoteToolToken(tokenId: string): boolean {
    const res = this.immediateTx(() =>
      this.db
        .prepare(`UPDATE remote_tool_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`)
        .run(Date.now(), tokenId)
    );
    return res.changes > 0;
  }

  public findRecentRemoteToolCallByClientRequestId(
    principalId: string,
    clientRequestId: string,
    windowMs = REMOTE_TOOL_LIMITS.DEDUP_WINDOW_MS,
    now = Date.now()
  ): RemoteToolCallRecord | undefined {
    const cutoff = now - windowMs;
    return this.db
      .prepare(
        `SELECT * FROM remote_tool_calls
         WHERE principal_id = ? AND client_request_id = ? AND created_at >= ?
         ORDER BY created_at DESC
         LIMIT 1`
      )
      .get(principalId, clientRequestId, cutoff) as RemoteToolCallRecord | undefined;
  }

  public recordDeniedRemoteToolCall(params: {
    requestId: string;
    principalId: string;
    team: string;
    clientRequestId?: string;
    argsHmac?: string;
    targetId: string;
    nodeId?: string | null;
    repoId?: string | null;
    op: string;
    workflowId?: string | null;
    policyVersion: number;
    errorCode: string;
  }): RemoteToolCallRecord {
    const now = Date.now();
    const usageDate = new Date(now).toISOString().slice(0, 10);
    this.immediateTx(() => {
      this.db
        .prepare(
          `INSERT INTO remote_tool_calls (
            request_id, principal_id, team, client_request_id, args_hmac,
            target_id, node_id, repo_id, op, workflow_id, policy_version,
            status, elapsed_ms, scanned_bytes, returned_bytes, reserved_bytes,
            error_code, settled, usage_date, created_at, finished_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'DENIED', 0, 0, 0, 0, ?, 1, ?, ?, ?)`
        )
        .run(
          params.requestId,
          params.principalId,
          params.team,
          params.clientRequestId ?? null,
          params.argsHmac ?? null,
          params.targetId,
          params.nodeId ?? null,
          params.repoId ?? null,
          params.op,
          params.workflowId ?? null,
          params.policyVersion,
          params.errorCode,
          usageDate,
          now,
          now
        );
    });
    return this.getRemoteToolCall(params.requestId)!;
  }

  /**
   * Atomically validates per-minute rate limit, daily UTC byte budget, per-principal & per-node
   * concurrency limits, reserves request + maxBytes, and inserts a DISPATCHED call record.
   * May shrink effective maxBytes if remaining daily budget is smaller than requested.
   */
  public reserveRemoteToolCallInTx(params: {
    requestId: string;
    principalId: string;
    team: string;
    clientRequestId?: string;
    argsHmac?: string;
    targetId: string;
    nodeId: string;
    repoId: string;
    op: string;
    workflowId?: string | null;
    policyVersion: number;
    requestedMaxBytes: number;
    perMinuteLimit?: number;
    dailyBytesLimit?: number;
    maxNodeConcurrency?: number;
    maxPrincipalConcurrency?: number;
    now?: number;
  }):
    | { ok: true; effectiveMaxBytes: number; call: RemoteToolCallRecord }
    | { ok: false; errorCode: 'RATE_LIMITED' | 'QUOTA_EXCEEDED' | 'CONCURRENCY_LIMIT'; message: string } {
    const now = params.now ?? Date.now();
    const iso = new Date(now).toISOString();
    const usageDate = iso.slice(0, 10);
    const dayKey = `day:${usageDate}`;
    const minKey = `min:${iso.slice(0, 16)}`;

    const perMinuteLimit = params.perMinuteLimit ?? REMOTE_TOOL_LIMITS.DEFAULT_PER_MINUTE_LIMIT;
    const dailyBytesLimit = params.dailyBytesLimit ?? REMOTE_TOOL_LIMITS.DEFAULT_DAILY_BYTES_LIMIT;
    const maxNodeConcurrency = params.maxNodeConcurrency ?? REMOTE_TOOL_LIMITS.DEFAULT_MAX_NODE_CONCURRENCY;
    const maxPrincipalConcurrency =
      params.maxPrincipalConcurrency ?? REMOTE_TOOL_LIMITS.DEFAULT_MAX_PRINCIPAL_CONCURRENCY;

    // 1. Concurrency checks (independent of Agent Run active_slots)
    const nodeInflight = (
      this.db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM remote_tool_calls
           WHERE node_id = ? AND status IN ('RECEIVED', 'AUTHORIZED', 'DISPATCHED')`
        )
        .get(params.nodeId) as { cnt: number }
    ).cnt;
    if (nodeInflight >= maxNodeConcurrency) {
      return {
        ok: false,
        errorCode: 'CONCURRENCY_LIMIT',
        message: `Node "${params.nodeId}" reached remote tool concurrency limit (${maxNodeConcurrency})`
      };
    }

    const principalInflight = (
      this.db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM remote_tool_calls
           WHERE principal_id = ? AND status IN ('RECEIVED', 'AUTHORIZED', 'DISPATCHED')`
        )
        .get(params.principalId) as { cnt: number }
    ).cnt;
    if (principalInflight >= maxPrincipalConcurrency) {
      return {
        ok: false,
        errorCode: 'CONCURRENCY_LIMIT',
        message: `Principal "${params.principalId}" reached concurrent tool call limit (${maxPrincipalConcurrency})`
      };
    }

    // 2. Per-minute rate check
    const minRow = this.db
      .prepare(`SELECT * FROM remote_tool_usage WHERE principal_id = ? AND window_key = ?`)
      .get(params.principalId, minKey) as RemoteToolUsageRecord | undefined;
    if ((minRow?.request_count ?? 0) >= perMinuteLimit) {
      return {
        ok: false,
        errorCode: 'RATE_LIMITED',
        message: `Per-minute remote tool rate limit exceeded (${perMinuteLimit}/min)`
      };
    }

    // 3. Daily UTC byte budget check (may shrink effectiveMaxBytes if partially remaining)
    const dayRow = this.db
      .prepare(`SELECT * FROM remote_tool_usage WHERE principal_id = ? AND window_key = ?`)
      .get(params.principalId, dayKey) as RemoteToolUsageRecord | undefined;
    const consumedOrReserved = (dayRow?.used_bytes ?? 0) + (dayRow?.reserved_bytes ?? 0);
    const remainingBytes = dailyBytesLimit - consumedOrReserved;
    if (remainingBytes < 256) {
      return {
        ok: false,
        errorCode: 'QUOTA_EXCEEDED',
        message: `Daily remote tool byte budget exceeded (${dailyBytesLimit} bytes/day)`
      };
    }

    const effectiveMaxBytes = Math.min(params.requestedMaxBytes, remainingBytes);

    // 4. Upsert minute and day usage atomically
    this.db
      .prepare(
        `INSERT INTO remote_tool_usage (principal_id, window_key, request_count, used_bytes, reserved_bytes, updated_at)
         VALUES (?, ?, 1, 0, 0, ?)
         ON CONFLICT(principal_id, window_key) DO UPDATE SET
           request_count = remote_tool_usage.request_count + 1,
           updated_at = excluded.updated_at`
      )
      .run(params.principalId, minKey, now);

    this.db
      .prepare(
        `INSERT INTO remote_tool_usage (principal_id, window_key, request_count, used_bytes, reserved_bytes, updated_at)
         VALUES (?, ?, 1, 0, ?, ?)
         ON CONFLICT(principal_id, window_key) DO UPDATE SET
           request_count = remote_tool_usage.request_count + 1,
           reserved_bytes = remote_tool_usage.reserved_bytes + excluded.reserved_bytes,
           updated_at = excluded.updated_at`
      )
      .run(params.principalId, dayKey, effectiveMaxBytes, now);

    // 5. Insert call record in DISPATCHED state
    this.db
      .prepare(
        `INSERT INTO remote_tool_calls (
          request_id, principal_id, team, client_request_id, args_hmac,
          target_id, node_id, repo_id, op, workflow_id, policy_version,
          status, elapsed_ms, scanned_bytes, returned_bytes, reserved_bytes,
          error_code, settled, usage_date, created_at, finished_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'DISPATCHED', 0, 0, 0, ?, NULL, 0, ?, ?, NULL)`
      )
      .run(
        params.requestId,
        params.principalId,
        params.team,
        params.clientRequestId ?? null,
        params.argsHmac ?? null,
        params.targetId,
        params.nodeId,
        params.repoId,
        params.op,
        params.workflowId ?? null,
        params.policyVersion,
        effectiveMaxBytes,
        usageDate,
        now
      );

    const call = this.getRemoteToolCall(params.requestId)!;
    return { ok: true, effectiveMaxBytes, call };
  }

  /**
   * Single atomic settlement guarded by `settled = 0`.
   * Releases reserved bytes on the reservation UTC date and charges actual returned bytes.
   * Returns `{ settledNow: false }` if already settled (e.g., timeout raced with result).
   */
  public settleRemoteToolCall(params: {
    requestId: string;
    status: Exclude<RemoteToolCallStatus, 'RECEIVED' | 'AUTHORIZED' | 'DISPATCHED'>;
    elapsedMs: number;
    scannedBytes: number;
    returnedBytes: number;
    errorCode?: string | null;
  }): { settledNow: boolean; call?: RemoteToolCallRecord } {
    return this.immediateTx(() => {
      const existing = this.getRemoteToolCall(params.requestId);
      if (!existing || existing.settled === 1) {
        return { settledNow: false, call: existing };
      }

      const now = Date.now();
      const res = this.db
        .prepare(
          `UPDATE remote_tool_calls
           SET status = ?,
               elapsed_ms = ?,
               scanned_bytes = ?,
               returned_bytes = ?,
               error_code = ?,
               settled = 1,
               finished_at = ?
           WHERE request_id = ? AND settled = 0`
        )
        .run(
          params.status,
          Math.max(0, Math.round(params.elapsedMs)),
          Math.max(0, Math.round(params.scannedBytes)),
          Math.max(0, Math.round(params.returnedBytes)),
          params.errorCode ?? null,
          now,
          params.requestId
        );

      if (res.changes === 0) {
        return { settledNow: false, call: this.getRemoteToolCall(params.requestId) };
      }

      // Release reserved_bytes on the original reservation UTC day and add actual returned_bytes
      const dayKey = `day:${existing.usage_date}`;
      this.db
        .prepare(
          `UPDATE remote_tool_usage
           SET reserved_bytes = MAX(0, reserved_bytes - ?),
               used_bytes = used_bytes + ?,
               updated_at = ?
           WHERE principal_id = ? AND window_key = ?`
        )
        .run(
          existing.reserved_bytes,
          Math.max(0, Math.round(params.returnedBytes)),
          now,
          existing.principal_id,
          dayKey
        );

      return { settledNow: true, call: this.getRemoteToolCall(params.requestId) };
    });
  }

  public reconcileInterruptedRemoteToolCalls(): string[] {
    return this.immediateTx(() => {
      const pending = this.db
        .prepare(
          `SELECT * FROM remote_tool_calls
           WHERE settled = 0 AND status IN ('RECEIVED', 'AUTHORIZED', 'DISPATCHED')`
        )
        .all() as RemoteToolCallRecord[];
      const ids: string[] = [];
      const now = Date.now();
      for (const row of pending) {
        const res = this.db
          .prepare(
            `UPDATE remote_tool_calls
             SET status = 'INTERRUPTED', error_code = 'INTERRUPTED', settled = 1, finished_at = ?
             WHERE request_id = ? AND settled = 0`
          )
          .run(now, row.request_id);
        if (res.changes > 0) {
          this.db
            .prepare(
              `UPDATE remote_tool_usage
               SET reserved_bytes = MAX(0, reserved_bytes - ?), updated_at = ?
               WHERE principal_id = ? AND window_key = ?`
            )
            .run(row.reserved_bytes, now, row.principal_id, `day:${row.usage_date}`);
          ids.push(row.request_id);
        }
      }
      return ids;
    });
  }

  public getRemoteToolCall(requestId: string): RemoteToolCallRecord | undefined {
    return this.db
      .prepare(`SELECT * FROM remote_tool_calls WHERE request_id = ?`)
      .get(requestId) as RemoteToolCallRecord | undefined;
  }

  public listRemoteToolCalls(filter?: {
    principalId?: string;
    targetId?: string;
    nodeId?: string;
    limit?: number;
  }): RemoteToolCallRecord[] {
    const limit = Math.min(200, Math.max(1, filter?.limit ?? 50));
    let rows = this.db
      .prepare(`SELECT * FROM remote_tool_calls ORDER BY created_at DESC LIMIT ?`)
      .all(limit) as RemoteToolCallRecord[];
    if (filter?.principalId) {
      rows = rows.filter((r) => r.principal_id === filter.principalId);
    }
    if (filter?.targetId) {
      rows = rows.filter((r) => r.target_id === filter.targetId);
    }
    if (filter?.nodeId) {
      rows = rows.filter((r) => r.node_id === filter.nodeId);
    }
    return rows;
  }

  public getRemoteToolUsage(principalId: string, windowKey?: string): RemoteToolUsageRecord | undefined {
    const key = windowKey ?? `day:${this.todayDateStr()}`;
    return this.db
      .prepare(`SELECT * FROM remote_tool_usage WHERE principal_id = ? AND window_key = ?`)
      .get(principalId, key) as RemoteToolUsageRecord | undefined;
  }

}
