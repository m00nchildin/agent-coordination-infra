import crypto from 'node:crypto';
import type {
  AgentAdapter,
  AdapterHandle,
  NodeEventEnvelope,
  NodeTransport,
  RunExecutionSpec
} from '../adapters/types.js';
import type { GaplessEventBus } from '../events/event-bus.js';
import {
  AppError,
  type ApprovalDecision,
  type ApprovalRecord,
  type ArtifactRecord,
  type LeaseMode,
  type MailboxKind,
  type MailboxMessageRecord,
  type ResourceLeaseRecord,
  type RunRecord,
  type StoredEvent,
  type TaskRecord,
  type WorkflowRecord
} from '../protocol/types.js';
import type { CoordinationStore, IdempotencyResult } from '../store/database.js';
import { PolicyEngine, redactSensitiveText } from './policy-engine.js';
import { NodeScheduler } from './scheduler.js';
import { WorkspaceManager, type WorktreeDiffResult } from './workspace-manager.js';

export class LocalNodeTransport implements NodeTransport {
  private readonly adapters = new Map<string, AgentAdapter>();
  private readonly activeHandles = new Map<string, { adapter: AgentAdapter; handle: AdapterHandle }>();
  private eventHandler?: (envelope: NodeEventEnvelope) => void;

  public registerAdapter(adapter: AgentAdapter): void {
    this.adapters.set(adapter.name, adapter);
  }

  public getHandle(runId: string): AdapterHandle | undefined {
    return this.activeHandles.get(runId)?.handle;
  }

  public onNodeEvent(handler: (envelope: NodeEventEnvelope) => void): void {
    this.eventHandler = handler;
  }

  public async dispatchRun(nodeId: string, spec: RunExecutionSpec): Promise<void> {
    const adapter = this.adapters.get(spec.agentType);
    if (!adapter) {
      throw new AppError(400, 'ADAPTER_NOT_FOUND', `No adapter registered for "${spec.agentType}"`);
    }

    const handle = await adapter.start(spec, (event) => {
      this.eventHandler?.({
        nodeId,
        workflowId: spec.workflowId,
        taskId: spec.taskId,
        runId: spec.runId,
        fencingToken: spec.fencingToken,
        event
      });
    });

    this.activeHandles.set(spec.runId, { adapter, handle });
  }

  public async deliverMailbox(
    _nodeId: string,
    runId: string,
    message: MailboxMessageRecord
  ): Promise<void> {
    const entry = this.activeHandles.get(runId);
    if (!entry) return;
    if (message.kind === 'steer' && entry.adapter.capabilities.supportsSteer) {
      await entry.adapter.steer(entry.handle, message.payload_json);
    }
  }

  public async respondApproval(
    _nodeId: string,
    runId: string,
    approvalId: string,
    decision: ApprovalDecision
  ): Promise<void> {
    const entry = this.activeHandles.get(runId);
    if (!entry) return;
    await entry.adapter.respondApproval(entry.handle, approvalId, decision);
  }

  public async cancelRun(_nodeId: string, runId: string, gracePeriodMs = 5000): Promise<void> {
    const entry = this.activeHandles.get(runId);
    if (!entry) return;
    this.activeHandles.delete(runId);
    await entry.adapter.cancel(entry.handle, gracePeriodMs);
  }

  public releaseHandle(runId: string): void {
    this.activeHandles.delete(runId);
  }

  public async shutdown(): Promise<void> {
    const entries = [...this.activeHandles.entries()];
    this.activeHandles.clear();
    await Promise.allSettled(
      entries.map(([, { adapter, handle }]) => adapter.dispose(handle))
    );
  }
}

export interface CoordinatorOptions {
  errorLoopThreshold?: number;
  workspaceManager?: WorkspaceManager;
  scheduler?: NodeScheduler;
}

interface DeferredTaskDispatchSpec {
  prompt: string;
  adapterConfig: Record<string, unknown>;
}

export class CoordinatorRuntime {
  public readonly store: CoordinationStore;
  public readonly eventBus: GaplessEventBus;
  public readonly transport: NodeTransport;
  public readonly workspaceManager: WorkspaceManager;
  public readonly scheduler: NodeScheduler;
  public readonly policyEngine = new PolicyEngine();
  private readonly errorLoopThreshold: number;
  private readonly deferredSpecs = new Map<string, DeferredTaskDispatchSpec>();

  constructor(
    store: CoordinationStore,
    eventBus: GaplessEventBus,
    transport: NodeTransport,
    options: CoordinatorOptions = {}
  ) {
    this.store = store;
    this.eventBus = eventBus;
    this.transport = transport;
    this.errorLoopThreshold = options.errorLoopThreshold ?? 3;
    this.workspaceManager = options.workspaceManager ?? new WorkspaceManager(store);
    this.scheduler = options.scheduler ?? new NodeScheduler(store, eventBus);

    this.transport.onNodeEvent((envelope) => {
      void this.handleNodeEvent(envelope);
    });
  }

  /**
   * Reconciles stale RUNNING / WAITING_APPROVAL runs from a previous process crash.
   */
  public startupReconcile(): string[] {
    const { reconciledRunIds, events } = this.store.reconcileInterruptedRuns();
    for (const ev of events) {
      this.eventBus.publish(ev);
    }
    return reconciledRunIds;
  }

  public createWorkflow(params: {
    principalId: string;
    requestId?: string;
    goal: string;
    maxDepth: number;
    maxTokens: number;
    ttlMs: number;
  }): IdempotencyResult<WorkflowRecord> {
    const emitted: StoredEvent[] = [];
    const result = this.store.withIdempotency(
      params.principalId,
      params.requestId,
      { op: 'createWorkflow', goal: params.goal, maxDepth: params.maxDepth, maxTokens: params.maxTokens },
      201,
      () => {
        const id = `wf-${crypto.randomUUID().slice(0, 8)}`;
        const { workflow, event } = this.store.createWorkflowInTx({
          id,
          goal: params.goal,
          maxDepth: params.maxDepth,
          maxTokens: params.maxTokens,
          deadlineAt: Date.now() + params.ttlMs
        });
        emitted.push(event);
        return workflow;
      }
    );

    for (const ev of emitted) this.eventBus.publish(ev);
    return result;
  }

  public async createAndDispatchTask(params: {
    principalId: string;
    requestId?: string;
    workflowId: string;
    parentTaskId?: string;
    agentType: string;
    prompt: string;
    selector: Record<string, unknown>;
    dependsOn: string[];
    maxTokens?: number;
    adapterConfig: Record<string, unknown>;
  }): Promise<IdempotencyResult<{ task: TaskRecord; run: RunRecord | null }>> {
    const emitted: StoredEvent[] = [];
    const result = this.store.withIdempotency(
      params.principalId,
      params.requestId,
      {
        op: 'createAndDispatchTask',
        workflowId: params.workflowId,
        parentTaskId: params.parentTaskId ?? null,
        agentType: params.agentType,
        prompt: params.prompt,
        selector: params.selector,
        dependsOn: params.dependsOn,
        maxTokens: params.maxTokens ?? null,
        adapterConfig: params.adapterConfig
      },
      201,
      () => {
        const taskId = `task-${crypto.randomUUID().slice(0, 8)}`;
        const { task, event: taskEvent } = this.store.createTaskInTx({
          id: taskId,
          workflowId: params.workflowId,
          parentTaskId: params.parentTaskId,
          agentType: params.agentType,
          selector: params.selector,
          dependsOn: params.dependsOn,
          maxTokens: params.maxTokens
        });
        emitted.push(taskEvent);

        if (task.state !== 'READY') {
          return { task, run: null };
        }

        const selectedNode = this.scheduler.selectNode(params.selector, params.agentType);
        const runId = `run-${crypto.randomUUID().slice(0, 8)}`;
        const { run, task: updatedTask, event: runEvent } = this.store.startRunInTx({
          runId,
          taskId: task.id,
          nodeId: selectedNode.id,
          causationId: params.requestId
        });
        this.store.adjustNodeActiveSlotsInTx(selectedNode.id, 1);
        emitted.push(runEvent);
        return { task: updatedTask, run };
      }
    );

    for (const ev of emitted) this.eventBus.publish(ev);

    if (!result.deduplicated) {
      if (result.data.run) {
        await this.dispatchToTransport(result.data.task, result.data.run, params.prompt, params.adapterConfig);
      } else {
        // Task is PENDING on upstream dependencies; save prompt/config for auto-dispatch when unlocked
        this.deferredSpecs.set(result.data.task.id, {
          prompt: params.prompt,
          adapterConfig: params.adapterConfig
        });
      }
    }

    return result;
  }

  public async dispatchNewRunForTask(params: {
    principalId: string;
    requestId?: string;
    taskId: string;
    prompt: string;
    adapterConfig: Record<string, unknown>;
  }): Promise<IdempotencyResult<RunRecord>> {
    const emitted: StoredEvent[] = [];
    let taskSnapshot: TaskRecord | undefined;

    const result = this.store.withIdempotency(
      params.principalId,
      params.requestId,
      {
        op: 'dispatchNewRunForTask',
        taskId: params.taskId,
        prompt: params.prompt,
        adapterConfig: params.adapterConfig
      },
      201,
      () => {
        const existingTask = this.store.getTask(params.taskId);
        const parsedSelector = existingTask
          ? (JSON.parse(existingTask.selector_json) as Record<string, unknown>)
          : {};
        const selectedNode = this.scheduler.selectNode(
          parsedSelector,
          existingTask?.agent_type ?? 'fake'
        );
        const runId = `run-${crypto.randomUUID().slice(0, 8)}`;
        const { run, task, event } = this.store.startRunInTx({
          runId,
          taskId: params.taskId,
          nodeId: selectedNode.id,
          causationId: params.requestId
        });
        this.store.adjustNodeActiveSlotsInTx(selectedNode.id, 1);
        taskSnapshot = task;
        emitted.push(event);
        return run;
      }
    );

    for (const ev of emitted) this.eventBus.publish(ev);

    if (!result.deduplicated && taskSnapshot) {
      await this.dispatchToTransport(taskSnapshot, result.data, params.prompt, params.adapterConfig);
    }

    return result;
  }

  /**
   * Breakpoint Fork: creates a forked task branching from an existing task / event sequence checkpoint
   * and immediately dispatches a fresh Run.
   */
  public async forkTask(params: {
    principalId: string;
    requestId?: string;
    sourceTaskId: string;
    prompt: string;
    forkAfterSeq?: number;
    agentType?: string;
    adapterConfig: Record<string, unknown>;
  }): Promise<IdempotencyResult<{ task: TaskRecord; run: RunRecord }>> {
    const sourceTask = this.store.getTask(params.sourceTaskId);
    if (!sourceTask) {
      throw new AppError(404, 'TASK_NOT_FOUND', `Source task "${params.sourceTaskId}" not found`);
    }

    const emitted: StoredEvent[] = [];
    const result = this.store.withIdempotency(
      params.principalId,
      params.requestId,
      {
        op: 'forkTask',
        sourceTaskId: params.sourceTaskId,
        prompt: params.prompt,
        forkAfterSeq: params.forkAfterSeq ?? null,
        agentType: params.agentType ?? sourceTask.agent_type,
        adapterConfig: params.adapterConfig
      },
      201,
      () => {
        const taskId = `task-${crypto.randomUUID().slice(0, 8)}`;
        const selector = {
          ...(JSON.parse(sourceTask.selector_json) as Record<string, unknown>),
          forkedFromTaskId: sourceTask.id,
          forkAfterSeq: params.forkAfterSeq ?? null
        };

        const { task, event: taskEvent } = this.store.createTaskInTx({
          id: taskId,
          workflowId: sourceTask.workflow_id,
          parentTaskId: sourceTask.parent_task_id,
          agentType: params.agentType ?? sourceTask.agent_type,
          selector,
          dependsOn: [],
          maxTokens: sourceTask.max_tokens
        });
        emitted.push(taskEvent);

        emitted.push(
          this.store.appendEventInTx({
            workflowId: sourceTask.workflow_id,
            taskId: task.id,
            type: 'task.forked',
            payload: {
              sourceTaskId: sourceTask.id,
              forkAfterSeq: params.forkAfterSeq ?? null
            }
          })
        );

        const selectedNode = this.scheduler.selectNode(selector, task.agent_type);
        const runId = `run-${crypto.randomUUID().slice(0, 8)}`;
        const { run, task: updatedTask, event: runEvent } = this.store.startRunInTx({
          runId,
          taskId: task.id,
          nodeId: selectedNode.id,
          causationId: params.requestId
        });
        this.store.adjustNodeActiveSlotsInTx(selectedNode.id, 1);
        emitted.push(runEvent);
        return { task: updatedTask, run };
      }
    );

    for (const ev of emitted) this.eventBus.publish(ev);

    if (!result.deduplicated) {
      await this.dispatchToTransport(
        result.data.task,
        result.data.run,
        params.prompt,
        params.adapterConfig
      );
    }

    return result;
  }

  public publishArtifact(params: {
    principalId: string;
    requestId?: string;
    workflowId: string;
    taskId: string;
    runId: string;
    fencingToken: number;
    name: string;
    uri: string;
    sha256: string;
  }): IdempotencyResult<ArtifactRecord> {
    const emitted: StoredEvent[] = [];
    const result = this.store.withIdempotency(
      params.principalId,
      params.requestId,
      {
        op: 'publishArtifact',
        workflowId: params.workflowId,
        taskId: params.taskId,
        runId: params.runId,
        fencingToken: params.fencingToken,
        name: params.name,
        uri: params.uri,
        sha256: params.sha256
      },
      201,
      () => {
        const id = `art-${crypto.randomUUID().slice(0, 8)}`;
        const { artifact, event } = this.store.publishArtifactInTx({
          id,
          workflowId: params.workflowId,
          taskId: params.taskId,
          runId: params.runId,
          fencingToken: params.fencingToken,
          name: params.name,
          uri: params.uri,
          sha256: params.sha256
        });
        emitted.push(event);
        return artifact;
      }
    );

    for (const ev of emitted) this.eventBus.publish(ev);
    return result;
  }

  public acquireResourceLease(params: {
    principalId: string;
    requestId?: string;
    resourceKey: string;
    taskId: string;
    runId: string;
    fencingToken: number;
    mode: LeaseMode;
    ttlMs: number;
  }): IdempotencyResult<ResourceLeaseRecord> {
    const emitted: StoredEvent[] = [];
    const result = this.store.withIdempotency(
      params.principalId,
      params.requestId,
      {
        op: 'acquireResourceLease',
        resourceKey: params.resourceKey,
        taskId: params.taskId,
        runId: params.runId,
        fencingToken: params.fencingToken,
        mode: params.mode
      },
      200,
      () => {
        const { lease, event } = this.store.acquireResourceLeaseInTx({
          resourceKey: params.resourceKey,
          taskId: params.taskId,
          runId: params.runId,
          fencingToken: params.fencingToken,
          mode: params.mode,
          ttlMs: params.ttlMs
        });
        emitted.push(event);
        return lease;
      }
    );

    for (const ev of emitted) this.eventBus.publish(ev);
    return result;
  }

  public releaseResourceLease(resourceKey: string, runId?: string): boolean {
    return this.store.immediateTx(() => this.store.releaseResourceLeaseInTx(resourceKey, runId));
  }

  public async getRunDiff(runId: string): Promise<WorktreeDiffResult> {
    const run = this.store.getRun(runId);
    if (!run) {
      throw new AppError(404, 'RUN_NOT_FOUND', `Run "${runId}" not found`);
    }
    if (!run.worktree_path) {
      return {
        baseCommit: run.base_commit ?? '',
        changedFiles: [],
        diff: ''
      };
    }
    return this.workspaceManager.getWorktreeDiff(run.worktree_path, run.base_commit ?? undefined);
  }

  public async sendMailboxMessage(params: {
    principalId: string;
    requestId?: string;
    taskId: string;
    kind: MailboxKind;
    payload: Record<string, unknown>;
    coalesceKey?: string;
  }): Promise<IdempotencyResult<{ message: MailboxMessageRecord; coalesced: boolean }>> {
    const emitted: StoredEvent[] = [];

    const result = this.store.withIdempotency(
      params.principalId,
      params.requestId,
      {
        op: 'sendMailboxMessage',
        taskId: params.taskId,
        kind: params.kind,
        payload: params.payload,
        coalesceKey: params.coalesceKey ?? null
      },
      202,
      () => {
        const id = `msg-${crypto.randomUUID().slice(0, 8)}`;
        const { message, coalesced, event } = this.store.enqueueMailboxInTx({
          id,
          taskId: params.taskId,
          kind: params.kind,
          payload: params.payload,
          coalesceKey: params.coalesceKey
        });
        emitted.push(event);
        return { message, coalesced };
      }
    );

    for (const ev of emitted) this.eventBus.publish(ev);

    if (!result.deduplicated) {
      if (params.kind === 'abort') {
        await this.cancelTaskCascade(params.taskId, 'ABORT_MAILBOX');
      } else if (params.kind === 'steer') {
        const activeRun = this.store.getActiveRunForTask(params.taskId);
        if (activeRun) {
          await this.transport.deliverMailbox(activeRun.node_id, activeRun.id, result.data.message);
          this.store.immediateTx(() => this.store.ackMailboxInTx(result.data.message.id));
        }
      }
    }

    return result;
  }

  /**
   * Cancels a task and recursively cascades cancellation to all descendant tasks.
   */
  public async cancelTaskCascade(taskId: string, reason = 'OPERATOR_CANCELLED'): Promise<string[]> {
    const taskIdsToCancel: string[] = [];
    const queue = [taskId];
    while (queue.length > 0) {
      const current = queue.shift()!;
      taskIdsToCancel.push(current);
      const children = this.store.listChildTasks(current);
      for (const child of children) {
        queue.push(child.id);
      }
    }

    const cancelledRunIds: string[] = [];
    const emitted: StoredEvent[] = [];
    const runsToStop: RunRecord[] = [];

    this.store.immediateTx(() => {
      for (const tid of taskIdsToCancel) {
        const activeRun = this.store.getActiveRunForTask(tid);
        if (activeRun) {
          const ev = this.store.transitionRunStateInTx({
            runId: activeRun.id,
            fencingToken: activeRun.fencing_token,
            nextRunState: 'CANCELLED',
            nextTaskState: 'CANCELLED',
            errorCode: reason,
            eventType: 'run.cancelled',
            eventPayload: { reason }
          });
          if (ev) {
            this.store.releaseResourceLeasesForRunInTx(activeRun.id);
            this.store.adjustNodeActiveSlotsInTx(activeRun.node_id, -1);
            emitted.push(ev);
            cancelledRunIds.push(activeRun.id);
            runsToStop.push(activeRun);
          }
        }
      }
    });

    for (const ev of emitted) this.eventBus.publish(ev);

    await Promise.allSettled(
      runsToStop.map((run) => this.transport.cancelRun(run.node_id, run.id))
    );

    return cancelledRunIds;
  }

  public async resolveApproval(params: {
    principalId: string;
    requestId?: string;
    approvalId: string;
    decision: ApprovalDecision;
  }): Promise<IdempotencyResult<ApprovalRecord>> {
    const emitted: StoredEvent[] = [];
    let runToNotify: RunRecord | undefined;

    const result = this.store.withIdempotency(
      params.principalId,
      params.requestId,
      { op: 'resolveApproval', approvalId: params.approvalId, decision: params.decision },
      200,
      () => {
        const { approval, event } = this.store.decideApprovalInTx(params.approvalId, params.decision);
        emitted.push(event);

        const run = this.store.getRun(approval.run_id);
        if (run && run.state === 'WAITING_APPROVAL' && params.decision === 'APPROVED') {
          const resumeEv = this.store.transitionRunStateInTx({
            runId: run.id,
            fencingToken: run.fencing_token,
            nextRunState: 'RUNNING',
            nextTaskState: 'RUNNING',
            eventType: 'run.resumed',
            eventPayload: { approvalId: approval.id }
          });
          if (resumeEv) emitted.push(resumeEv);
        }
        runToNotify = run;
        return approval;
      }
    );

    for (const ev of emitted) this.eventBus.publish(ev);

    if (!result.deduplicated && runToNotify) {
      await this.transport.respondApproval(
        runToNotify.node_id,
        runToNotify.id,
        params.approvalId,
        params.decision
      );
    }

    return result;
  }

  private async dispatchToTransport(
    task: TaskRecord,
    run: RunRecord,
    prompt: string,
    adapterConfig: Record<string, unknown>
  ): Promise<void> {
    const worktreePath =
      typeof adapterConfig.worktreePath === 'string' ? adapterConfig.worktreePath : undefined;
    const baseCommit =
      typeof adapterConfig.baseCommit === 'string' ? adapterConfig.baseCommit : undefined;

    await this.transport.dispatchRun(run.node_id, {
      workflowId: task.workflow_id,
      taskId: task.id,
      runId: run.id,
      fencingToken: run.fencing_token,
      agentType: task.agent_type,
      prompt,
      worktreePath,
      baseCommit,
      adapterConfig
    });

    if (this.transport instanceof LocalNodeTransport) {
      const handle = this.transport.getHandle(run.id);
      if (handle || worktreePath || baseCommit) {
        this.store.updateRunExecutionMetadata(run.id, {
          pgid: handle?.pgid ?? null,
          providerSessionId: handle?.providerSessionId ?? null,
          worktreePath: worktreePath ?? null,
          baseCommit: baseCommit ?? null
        });
      }
    }
  }

  private async handleNodeEvent(envelope: NodeEventEnvelope): Promise<void> {
    const { workflowId, taskId, runId, fencingToken, event } = envelope;

    // Fencing check: ignore stale events from superseded or terminated runs
    const run = this.store.getRun(runId);
    if (!run || run.fencing_token !== fencingToken) return;
    if (run.state !== 'RUNNING' && run.state !== 'WAITING_APPROVAL') return;

    const emitted: StoredEvent[] = [];
    const unlockedTasks: TaskRecord[] = [];
    let mustCancelRun = false;

    this.store.immediateTx(() => {
      // 1. Account for token usage & check budget circuit breaker
      const deltaTokens = 'tokens' in event && typeof event.tokens === 'number' ? event.tokens : 0;
      if (deltaTokens > 0) {
        const budget = this.store.recordTokenUsageInTx(taskId, deltaTokens);
        if (budget.exceeded) {
          const ev = this.store.transitionRunStateInTx({
            runId,
            fencingToken,
            nextRunState: 'CANCELLED',
            nextTaskState: 'CIRCUIT_OPEN',
            errorCode: 'BUDGET_EXCEEDED',
            eventType: 'circuit.tripped',
            eventPayload: { reason: 'BUDGET_EXCEEDED', ...budget }
          });
          if (ev) {
            this.store.releaseResourceLeasesForRunInTx(runId);
          this.store.adjustNodeActiveSlotsInTx(run.node_id, -1);
            this.store.adjustNodeActiveSlotsInTx(run.node_id, -1);
            emitted.push(ev);
          }
          emitted.push(this.store.updateWorkflowStateInTx(workflowId, 'HALTED', 'BUDGET_EXCEEDED'));
          mustCancelRun = true;
          return;
        }
      }

      // 2. Dispatch by event type
      if (event.type === 'message.delta') {
        const dlp = redactSensitiveText(event.text);
        emitted.push(
          this.store.appendEventInTx({
            workflowId,
            taskId,
            runId,
            type: 'agent.message.delta',
            payload: {
              text: dlp.redacted,
              ...(dlp.findings.length > 0 ? { dlpRedacted: dlp.findings } : {})
            }
          })
        );
        return;
      }

      if (event.type === 'tool.started') {
        emitted.push(
          this.store.appendEventInTx({
            workflowId,
            taskId,
            runId,
            type: 'tool.started',
            payload: { tool: event.tool, args: event.args ?? {} }
          })
        );
        return;
      }

      if (event.type === 'tool.completed') {
        emitted.push(
          this.store.appendEventInTx({
            workflowId,
            taskId,
            runId,
            type: 'tool.completed',
            payload: { tool: event.tool, ok: event.ok, errorSignature: event.errorSignature ?? null }
          })
        );

        if (!event.ok && event.errorSignature) {
          const loop = this.store.recordErrorSignatureInTx(
            taskId,
            event.errorSignature,
            this.errorLoopThreshold
          );
          if (loop.tripped) {
            const ev = this.store.transitionRunStateInTx({
              runId,
              fencingToken,
              nextRunState: 'CANCELLED',
              nextTaskState: 'CIRCUIT_OPEN',
              errorCode: 'LOOP_CIRCUIT_OPEN',
              eventType: 'circuit.tripped',
              eventPayload: {
                reason: 'REPEATED_ERROR_LOOP',
                errorSignature: event.errorSignature,
                count: loop.count
              }
            });
            if (ev) {
              this.store.releaseResourceLeasesForRunInTx(runId);
          this.store.adjustNodeActiveSlotsInTx(run.node_id, -1);
            this.store.adjustNodeActiveSlotsInTx(run.node_id, -1);
              emitted.push(ev);
            }
            mustCancelRun = true;
          }
        }
        return;
      }

      if (event.type === 'approval.required') {
        const waitEv = this.store.transitionRunStateInTx({
          runId,
          fencingToken,
          nextRunState: 'WAITING_APPROVAL',
          nextTaskState: 'WAITING_APPROVAL',
          eventType: 'run.waiting_approval',
          eventPayload: { approvalId: event.approvalId }
        });
        if (waitEv) emitted.push(waitEv);

        const { event: aprEv } = this.store.createApprovalInTx({
          id: event.approvalId,
          taskId,
          runId,
          actionSummary: event.actionSummary,
          expiresAt: Date.now() + (event.ttlMs ?? 60_000)
        });
        emitted.push(aprEv);
        return;
      }

      if (event.type === 'completed') {
        const ev = this.store.transitionRunStateInTx({
          runId,
          fencingToken,
          nextRunState: 'SUCCEEDED',
          nextTaskState: 'SUCCEEDED',
          eventType: 'run.completed',
          eventPayload: (() => {
            const dlp = redactSensitiveText(event.summary);
            return {
              summary: dlp.redacted,
              ...(dlp.findings.length > 0 ? { dlpRedacted: dlp.findings } : {})
            };
          })()
        });
        if (ev) {
          this.store.releaseResourceLeasesForRunInTx(runId);
          this.store.adjustNodeActiveSlotsInTx(run.node_id, -1);
          emitted.push(ev);
          const unlocked = this.store.unlockDependentTasksInTx(taskId);
          emitted.push(...unlocked.events);
          unlockedTasks.push(...unlocked.readyTasks);
        }
        return;
      }

      if (event.type === 'failed') {
        const ev = this.store.transitionRunStateInTx({
          runId,
          fencingToken,
          nextRunState: 'FAILED',
          nextTaskState: 'FAILED',
          errorCode: event.errorCode,
          eventType: 'run.failed',
          eventPayload: { message: event.message }
        });
        if (ev) {
          this.store.releaseResourceLeasesForRunInTx(runId);
          this.store.adjustNodeActiveSlotsInTx(run.node_id, -1);
          emitted.push(ev);
        }
        return;
      }

      if (event.type === 'cancelled') {
        const ev = this.store.transitionRunStateInTx({
          runId,
          fencingToken,
          nextRunState: 'CANCELLED',
          nextTaskState: 'CANCELLED',
          errorCode: event.reason,
          eventType: 'run.cancelled',
          eventPayload: { reason: event.reason }
        });
        if (ev) {
          this.store.releaseResourceLeasesForRunInTx(runId);
          this.store.adjustNodeActiveSlotsInTx(run.node_id, -1);
          emitted.push(ev);
        }
      }
    });

    for (const ev of emitted) {
      this.eventBus.publish(ev);
    }

    if (mustCancelRun) {
      await this.transport.cancelRun(envelope.nodeId, runId);
    } else if (
      event.type === 'completed' ||
      event.type === 'failed' ||
      event.type === 'cancelled'
    ) {
      if (this.transport instanceof LocalNodeTransport) {
        this.transport.releaseHandle(runId);
      }
    }

    // Automatically dispatch newly unlocked DAG dependent tasks
    for (const readyTask of unlockedTasks) {
      const deferred = this.deferredSpecs.get(readyTask.id);
      if (!deferred) continue;
      this.deferredSpecs.delete(readyTask.id);
      try {
        await this.dispatchNewRunForTask({
          principalId: 'dag-scheduler',
          taskId: readyTask.id,
          prompt: deferred.prompt,
          adapterConfig: deferred.adapterConfig
        });
      } catch {
        // Ignore if workflow was halted/cancelled concurrently
      }
    }
  }

  /**
   * v0.3 Intranet Cross-Team / Cross-Person Agent Consultation:
   * - Resolves target Agent Card
   * - Checks PolicyEngine (PUBLIC / TEAM / APPROVAL_REQUIRED) & Caller Daily Token Budget
   * - Enforces read-only sandbox & allowedPaths from Agent Card
   * - Automatically gates cross-team / restricted calls behind owner Approval when required
   */
  public async consultAgent(params: {
    principalId: string;
    callerTeam?: string;
    requestId?: string;
    agentCardId: string;
    question: string;
    workflowId?: string;
    adapterConfig?: Record<string, unknown>;
  }) {
    const card = this.store.getAgentCard(params.agentCardId);
    if (!card) {
      throw new AppError(404, 'AGENT_CARD_NOT_FOUND', `Agent card "${params.agentCardId}" not found`);
    }

    this.policyEngine.assertCallerBudget(this.store, params.principalId, 1);
    const decision = this.policyEngine.authorizeConsultation(
      { principalId: params.principalId, team: params.callerTeam },
      card
    );
    if (!decision.allowed) {
      throw new AppError(403, 'CONSULTATION_DENIED', decision.reason);
    }

    let workflowId = params.workflowId;
    if (!workflowId) {
      const wf = this.createWorkflow({
        principalId: params.principalId,
        goal: `Consult [${card.display_name}]: ${params.question.slice(0, 120)}`,
        maxDepth: 3,
        maxTokens: 100_000,
        ttlMs: 30 * 60 * 1000
      });
      workflowId = wf.data.id;
    }

    let repos: string[] = [];
    try {
      const parsed = JSON.parse(card.repos_json);
      if (Array.isArray(parsed)) repos = parsed.map(String);
    } catch {
      repos = [];
    }

    const enforcedAdapterConfig: Record<string, unknown> = {
      ...(params.adapterConfig ?? {}),
      readOnly: card.read_only === 1,
      allowedPaths: repos,
      agentCardId: card.id
    };

    const consultationPrompt =
      `[INTRANET CONSULTATION | caller=${params.principalId}${params.callerTeam ? ` team=${params.callerTeam}` : ''} | target=${card.id} | readOnly=${card.read_only === 1}]\n` +
      `Please answer concisely with exact file/line/commit citations where applicable.\n` +
      `Question: ${params.question}`;

    if (decision.requiresApproval) {
      // Create task & run gated by an explicit Owner Approval before execution
      const taskId = `task-${crypto.randomUUID().slice(0, 8)}`;
      const runId = `run-${crypto.randomUUID().slice(0, 8)}`;
      const approvalId = `apr-${crypto.randomUUID().slice(0, 8)}`;
      const emitted: StoredEvent[] = [];

      const { task, run, approval } = this.store.immediateTx(() => {
        const created = this.store.createTaskInTx({
          id: taskId,
          workflowId,
          agentType: card.agent_type,
          selector: { nodeId: card.node_id, agentCardId: card.id },
          dependsOn: [],
          maxTokens: 50_000
        });
        emitted.push(created.event);

        const started = this.store.startRunInTx({
          runId,
          taskId,
          nodeId: card.node_id
        });
        emitted.push(started.event);

        const waitEv = this.store.transitionRunStateInTx({
          runId: started.run.id,
          fencingToken: started.run.fencing_token,
          nextRunState: 'WAITING_APPROVAL',
          nextTaskState: 'WAITING_APPROVAL',
          eventType: 'run.waiting_approval',
          eventPayload: { approvalId, reason: decision.reason, ownerUid: card.owner_uid }
        });
        if (waitEv) emitted.push(waitEv);

        const aprRes = this.store.createApprovalInTx({
          id: approvalId,
          taskId,
          runId: started.run.id,
          actionSummary: `[Consultation Approval for ${card.owner_uid}] ${params.principalId} asks "${card.display_name}": ${params.question.slice(0, 140)}`,
          expiresAt: Date.now() + 15 * 60 * 1000
        });
        emitted.push(aprRes.event);
        return { task: started.task, run: started.run, approval: aprRes.approval };
      });

      for (const ev of emitted) this.eventBus.publish(ev);
      return {
        statusCode: 202,
        data: {
          status: 'WAITING_APPROVAL',
          reason: decision.reason,
          ownerUid: card.owner_uid,
          workflowId,
          task,
          run,
          approval
        }
      };
    }

    const dispatched = await this.createAndDispatchTask({
      principalId: params.principalId,
      requestId: params.requestId,
      workflowId,
      agentType: card.agent_type,
      prompt: consultationPrompt,
      selector: { nodeId: card.node_id, agentCardId: card.id },
      dependsOn: [],
      adapterConfig: enforcedAdapterConfig
    });

    // Deduct nominal consultation accounting (or real token consumption)
    this.store.consumeCallerBudget(params.principalId, 100);

    return {
      statusCode: dispatched.statusCode,
      data: {
        status: 'DISPATCHED',
        reason: decision.reason,
        agentCard: card,
        workflowId,
        ...dispatched.data
      }
    };
  }

}
