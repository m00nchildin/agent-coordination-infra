import crypto from 'node:crypto';
import type { ApprovalDecision } from '../protocol/types.js';
import type {
  AdapterCapabilities,
  AdapterEvent,
  AdapterHandle,
  AgentAdapter,
  RunExecutionSpec
} from './types.js';

export type FakeScenario =
  | 'normal'
  | 'approval_required'
  | 'error_loop'
  | 'token_burst'
  | 'crash'
  | 'high_volume_events'
  | 'hang_until_cancel';

interface ActiveFakeRun {
  handle: AdapterHandle;
  cancelled: boolean;
  steeredMessages: string[];
  approvalResolver?: (decision: ApprovalDecision) => void;
  timer?: NodeJS.Timeout;
}

/**
 * Deterministic chaos test double for validating state machine, backpressure,
 * gapless replay, approval single-consume, cascade abort, and circuit breakers.
 */
export class FakeAdapter implements AgentAdapter {
  public readonly name = 'fake';
  public readonly capabilities: AdapterCapabilities = {
    supportsNativeApproval: true,
    supportsSteer: true,
    supportsResume: false,
    supportsCancel: true
  };

  private readonly runs = new Map<string, ActiveFakeRun>();

  public async start(
    spec: RunExecutionSpec,
    onEvent: (event: AdapterEvent) => void
  ): Promise<AdapterHandle> {
    const handle: AdapterHandle = {
      runId: spec.runId,
      fencingToken: spec.fencingToken
    };

    const state: ActiveFakeRun = {
      handle,
      cancelled: false,
      steeredMessages: []
    };
    this.runs.set(spec.runId, state);

    const scenario = (spec.adapterConfig.scenario as FakeScenario | undefined) ?? 'normal';
    const delayMs = Number(spec.adapterConfig.delayMs ?? 10);

    queueMicrotask(() => {
      if (!state.cancelled) {
        void this.executeScenario(spec, state, scenario, delayMs, onEvent);
      }
    });
    return handle;
  }

  public async steer(handle: AdapterHandle, message: string): Promise<void> {
    const run = this.runs.get(handle.runId);
    if (run) {
      run.steeredMessages.push(message);
    }
  }

  public async respondApproval(
    handle: AdapterHandle,
    _approvalId: string,
    decision: ApprovalDecision
  ): Promise<void> {
    const run = this.runs.get(handle.runId);
    if (run?.approvalResolver) {
      const resolve = run.approvalResolver;
      run.approvalResolver = undefined;
      resolve(decision);
    }
  }

  public async cancel(handle: AdapterHandle): Promise<void> {
    const run = this.runs.get(handle.runId);
    if (!run) return;
    run.cancelled = true;
    if (run.timer) {
      clearTimeout(run.timer);
      run.timer = undefined;
    }
    if (run.approvalResolver) {
      const resolve = run.approvalResolver;
      run.approvalResolver = undefined;
      resolve('DENIED');
    }
    this.runs.delete(handle.runId);
  }

  public async dispose(handle: AdapterHandle): Promise<void> {
    await this.cancel(handle);
  }

  public getActiveRunCount(): number {
    return this.runs.size;
  }

  private async executeScenario(
    spec: RunExecutionSpec,
    state: ActiveFakeRun,
    scenario: FakeScenario,
    delayMs: number,
    onEvent: (event: AdapterEvent) => void
  ): Promise<void> {
    const sleep = (ms: number) =>
      new Promise<void>((resolve) => {
        state.timer = setTimeout(() => {
          state.timer = undefined;
          resolve();
        }, ms);
      });

    try {
      if (scenario === 'normal') {
        onEvent({ type: 'message.delta', text: `Analyzing: ${spec.prompt}`, tokens: 120 });
        await sleep(delayMs);
        if (state.cancelled) return;
        onEvent({ type: 'tool.started', tool: 'read_file', args: { path: 'src/index.ts' } });
        await sleep(delayMs);
        if (state.cancelled) return;
        onEvent({ type: 'tool.completed', tool: 'read_file', ok: true, tokens: 80 });
        onEvent({
          type: 'completed',
          summary: `Completed (${state.steeredMessages.length} steers applied)`,
          tokens: 50
        });
        return;
      }

      if (scenario === 'approval_required') {
        const approvalId =
          (spec.adapterConfig.approvalId as string | undefined) ?? `apr-${crypto.randomUUID().slice(0, 8)}`;
        onEvent({ type: 'message.delta', text: 'Preparing sensitive action...', tokens: 40 });
        onEvent({
          type: 'approval.required',
          approvalId,
          actionSummary: 'Apply database migration in workspace',
          ttlMs: Number(spec.adapterConfig.approvalTtlMs ?? 60_000)
        });

        const decision = await new Promise<ApprovalDecision>((resolve) => {
          state.approvalResolver = resolve;
        });

        if (state.cancelled) return;
        if (decision === 'APPROVED') {
          onEvent({ type: 'tool.completed', tool: 'apply_migration', ok: true, tokens: 60 });
          onEvent({ type: 'completed', summary: 'Sensitive action approved and applied', tokens: 30 });
        } else {
          onEvent({ type: 'cancelled', reason: 'Approval denied by operator' });
        }
        return;
      }

      if (scenario === 'error_loop') {
        const iterations = Number(spec.adapterConfig.iterations ?? 20);
        const signature = String(spec.adapterConfig.errorSignature ?? 'ERR_SYNTAX_LOOP');
        for (let i = 0; i < iterations; i++) {
          if (state.cancelled) return;
          onEvent({
            type: 'tool.completed',
            tool: 'run_test',
            ok: false,
            errorSignature: signature,
            tokens: 50
          });
          await sleep(delayMs);
        }
        if (!state.cancelled) {
          onEvent({ type: 'failed', errorCode: 'MAX_RETRIES', message: 'Loop exhausted' });
        }
        return;
      }

      if (scenario === 'token_burst') {
        const chunkTokens = Number(spec.adapterConfig.chunkTokens ?? 5000);
        const chunks = Number(spec.adapterConfig.chunks ?? 10);
        for (let i = 0; i < chunks; i++) {
          if (state.cancelled) return;
          onEvent({ type: 'message.delta', text: `burst-${i}`, tokens: chunkTokens });
          await sleep(delayMs);
        }
        if (!state.cancelled) {
          onEvent({ type: 'completed', summary: 'Burst done', tokens: 10 });
        }
        return;
      }

      if (scenario === 'crash') {
        onEvent({ type: 'message.delta', text: 'Starting risky operation...', tokens: 20 });
        await sleep(delayMs);
        if (state.cancelled) return;
        onEvent({
          type: 'failed',
          errorCode: 'PROCESS_CRASHED',
          message: 'Simulated SIGSEGV / exit(1)',
          errorSignature: 'ERR_PROCESS_CRASH'
        });
        return;
      }

      if (scenario === 'high_volume_events') {
        const count = Number(spec.adapterConfig.eventCount ?? 1000);
        const yieldEvery = Number(spec.adapterConfig.yieldEvery ?? 100);
        for (let i = 0; i < count; i++) {
          if (state.cancelled) return;
          onEvent({ type: 'message.delta', text: `evt-${i + 1}`, tokens: 1 });
          if ((i + 1) % yieldEvery === 0) {
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
        }
        if (!state.cancelled) {
          onEvent({ type: 'completed', summary: `Emitted ${count} events`, tokens: 1 });
        }
        return;
      }

      if (scenario === 'hang_until_cancel') {
        onEvent({ type: 'message.delta', text: 'Running long task...', tokens: 10 });
        while (!state.cancelled) {
          await sleep(50);
        }
      }
    } finally {
      this.runs.delete(spec.runId);
    }
  }
}
