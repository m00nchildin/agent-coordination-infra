import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { AppError, type ApprovalDecision } from '../protocol/types.js';
import type {
  AdapterCapabilities,
  AdapterEvent,
  AdapterHandle,
  AgentAdapter,
  RunExecutionSpec
} from './types.js';

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string; data?: unknown };
}

interface PendingRpcRequest {
  resolve: (result: Record<string, unknown>) => void;
  reject: (err: Error) => void;
}

interface ActiveCodexRun {
  handle: AdapterHandle;
  child: ChildProcessWithoutNullStreams;
  onEvent: (event: AdapterEvent) => void;
  pendingRequests: Map<string | number, PendingRpcRequest>;
  pendingApprovals: Map<string, string | number>;
  nextRequestId: number;
  threadId?: string;
  turnId?: string;
  terminated: boolean;
  cancelled: boolean;
  stderrLines: string[];
}

function terminateProcessGroup(child: ChildProcessWithoutNullStreams, gracePeriodMs: number): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }

    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      resolve();
    };

    child.once('exit', finish);

    const sendSignal = (sig: NodeJS.Signals) => {
      try {
        if (process.platform !== 'win32' && child.pid) {
          process.kill(-child.pid, sig);
        } else if (process.platform === 'win32' && child.pid) {
          execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], () => undefined);
        } else {
          child.kill(sig);
        }
      } catch {
        // Process already exited
      }
    };

    sendSignal('SIGTERM');

    const killTimer = setTimeout(() => {
      sendSignal('SIGKILL');
      setTimeout(finish, 100);
    }, Math.max(50, gracePeriodMs));
  });
}

/**
 * Bidirectional JSON-RPC 2.0 adapter for `codex app-server`.
 * Supports thread start/resume, mid-turn steering, native server-initiated approvals,
 * and process-group cancellation.
 */
export class CodexAdapter implements AgentAdapter {
  public readonly name = 'codex';
  public readonly capabilities: AdapterCapabilities = {
    supportsNativeApproval: true,
    supportsSteer: true,
    supportsResume: true,
    supportsCancel: true
  };

  private readonly runs = new Map<string, ActiveCodexRun>();

  public async start(
    spec: RunExecutionSpec,
    onEvent: (event: AdapterEvent) => void
  ): Promise<AdapterHandle> {
    const command = String(spec.adapterConfig.command ?? process.env.CODEX_BIN ?? 'codex');
    const args = Array.isArray(spec.adapterConfig.args)
      ? spec.adapterConfig.args.map(String)
      : ['app-server'];
    const cwd = String(spec.worktreePath ?? spec.adapterConfig.cwd ?? process.cwd());
    const envOverrides =
      spec.adapterConfig.env && typeof spec.adapterConfig.env === 'object'
        ? (spec.adapterConfig.env as Record<string, string>)
        : {};

    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...envOverrides },
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32'
    });

    const handle: AdapterHandle = {
      runId: spec.runId,
      fencingToken: spec.fencingToken,
      pgid: child.pid
    };

    const runState: ActiveCodexRun = {
      handle,
      child,
      onEvent,
      pendingRequests: new Map(),
      pendingApprovals: new Map(),
      nextRequestId: 1,
      terminated: false,
      cancelled: false,
      stderrLines: []
    };
    this.runs.set(spec.runId, runState);

    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const msg = JSON.parse(trimmed) as JsonRpcMessage;
        this.handleIncomingMessage(runState, msg);
      } catch {
        // Ignore non-JSON diagnostic lines on stdout
      }
    });

    const errRl = readline.createInterface({ input: child.stderr });
    errRl.on('line', (line) => {
      if (runState.stderrLines.length < 20) {
        runState.stderrLines.push(line);
      }
    });

    child.on('error', (err) => {
      if (runState.terminated) return;
      runState.terminated = true;
      this.rejectPendingRequests(runState, err);
      this.runs.delete(spec.runId);
      if (!runState.cancelled) {
        onEvent({
          type: 'failed',
          errorCode: 'CODEX_SPAWN_ERROR',
          message: err.message,
          errorSignature: 'ERR_CODEX_SPAWN'
        });
      }
    });

    child.on('exit', (code, signal) => {
      rl.close();
      errRl.close();
      if (runState.terminated) return;
      runState.terminated = true;
      this.rejectPendingRequests(
        runState,
        new Error(`codex app-server exited (code=${code}, signal=${signal})`)
      );
      this.runs.delete(spec.runId);
      if (!runState.cancelled) {
        onEvent({
          type: 'failed',
          errorCode: 'CODEX_PROCESS_EXITED',
          message:
            runState.stderrLines.join('\n') ||
            `codex app-server exited unexpectedly (code=${code}, signal=${signal})`,
          errorSignature: `ERR_CODEX_EXIT_${code ?? signal ?? 'UNKNOWN'}`
        });
      }
    });

    try {
      await this.sendRequest(runState, 'initialize', {
        clientInfo: { name: 'agent-coordination-infra', version: '0.1.0' }
      });

      const resumeSessionId =
        typeof spec.adapterConfig.providerSessionId === 'string'
          ? spec.adapterConfig.providerSessionId
          : undefined;

      if (resumeSessionId) {
        const resumed = await this.sendRequest(runState, 'thread/resume', {
          threadId: resumeSessionId,
          cwd
        });
        runState.threadId = String(resumed.threadId ?? resumeSessionId);
      } else {
        const started = await this.sendRequest(runState, 'thread/start', {
          cwd,
          model: spec.adapterConfig.model
        });
        runState.threadId = String(started.threadId ?? `thr-${crypto.randomUUID().slice(0, 8)}`);
      }
      handle.providerSessionId = runState.threadId;

      const turn = await this.sendRequest(runState, 'turn/start', {
        threadId: runState.threadId,
        input: [{ type: 'text', text: spec.prompt }],
        prompt: spec.prompt,
        taskId: spec.taskId,
        runId: spec.runId
      });
      if (turn.turnId) {
        runState.turnId = String(turn.turnId);
      }
    } catch (err) {
      await this.cancel(handle, 500);
      throw err instanceof AppError
        ? err
        : new AppError(
            502,
            'CODEX_HANDSHAKE_FAILED',
            err instanceof Error ? err.message : String(err)
          );
    }

    return handle;
  }

  public async steer(handle: AdapterHandle, message: string): Promise<void> {
    const runState = this.runs.get(handle.runId);
    if (!runState || runState.terminated) return;
    this.sendRaw(runState, {
      jsonrpc: '2.0',
      method: 'turn/steer',
      params: {
        threadId: runState.threadId,
        turnId: runState.turnId,
        message
      }
    });
  }

  public async respondApproval(
    handle: AdapterHandle,
    approvalId: string,
    decision: ApprovalDecision
  ): Promise<void> {
    const runState = this.runs.get(handle.runId);
    if (!runState || runState.terminated) return;

    const rpcRequestId = runState.pendingApprovals.get(approvalId);
    if (rpcRequestId === undefined) {
      return;
    }
    runState.pendingApprovals.delete(approvalId);

    this.sendRaw(runState, {
      jsonrpc: '2.0',
      id: rpcRequestId,
      result: {
        approvalId,
        decision: decision === 'APPROVED' ? 'accept' : 'decline',
        approved: decision === 'APPROVED'
      }
    });
  }

  public async cancel(handle: AdapterHandle, gracePeriodMs = 2000): Promise<void> {
    const runState = this.runs.get(handle.runId);
    if (!runState) return;
    runState.cancelled = true;
    runState.terminated = true;
    this.runs.delete(handle.runId);

    try {
      this.sendRaw(runState, {
        jsonrpc: '2.0',
        method: 'turn/interrupt',
        params: { threadId: runState.threadId, turnId: runState.turnId }
      });
    } catch {
      // stdin may already be closed
    }

    this.rejectPendingRequests(runState, new Error('Run cancelled'));
    await terminateProcessGroup(runState.child, gracePeriodMs);
  }

  public async dispose(handle: AdapterHandle): Promise<void> {
    await this.cancel(handle, 1000);
  }

  public getActiveRunCount(): number {
    return this.runs.size;
  }

  private sendRaw(runState: ActiveCodexRun, payload: Record<string, unknown>): void {
    if (!runState.child.stdin.writable) return;
    runState.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private sendRequest(
    runState: ActiveCodexRun,
    method: string,
    params: Record<string, unknown>,
    timeoutMs = 15_000
  ): Promise<Record<string, unknown>> {
    const id = runState.nextRequestId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        runState.pendingRequests.delete(id);
        reject(new Error(`Codex JSON-RPC request "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      runState.pendingRequests.set(id, {
        resolve: (result) => {
          clearTimeout(timer);
          resolve(result);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        }
      });

      this.sendRaw(runState, { jsonrpc: '2.0', id, method, params });
    });
  }

  private rejectPendingRequests(runState: ActiveCodexRun, err: Error): void {
    for (const pending of runState.pendingRequests.values()) {
      pending.reject(err);
    }
    runState.pendingRequests.clear();
  }

  private handleIncomingMessage(runState: ActiveCodexRun, msg: JsonRpcMessage): void {
    // 1. Response to a client-initiated JSON-RPC request
    if (msg.id !== undefined && !msg.method) {
      const pending = runState.pendingRequests.get(msg.id);
      if (!pending) return;
      runState.pendingRequests.delete(msg.id);
      if (msg.error) {
        pending.reject(new Error(msg.error.message ?? `JSON-RPC error ${msg.error.code ?? -1}`));
      } else {
        pending.resolve(msg.result ?? {});
      }
      return;
    }

    if (!msg.method || runState.terminated) return;
    const params = msg.params ?? {};

    // 2. Server-initiated approval request (has both id and method)
    if (
      msg.id !== undefined &&
      (msg.method === 'item/commandExecution/requestApproval' ||
        msg.method === 'item/fileChange/requestApproval' ||
        msg.method === 'approval/request')
    ) {
      const approvalId = String(
        params.approvalId ?? `apr-${crypto.randomUUID().slice(0, 8)}`
      );
      runState.pendingApprovals.set(approvalId, msg.id);
      const actionSummary = String(
        params.actionSummary ??
          params.command ??
          params.reason ??
          `${msg.method} requires operator approval`
      );
      runState.onEvent({
        type: 'approval.required',
        approvalId,
        actionSummary,
        ttlMs: typeof params.ttlMs === 'number' ? params.ttlMs : 60_000
      });
      return;
    }

    // 3. Notifications
    if (msg.method === 'item/agentMessage/delta' || msg.method === 'message.delta') {
      runState.onEvent({
        type: 'message.delta',
        text: String(params.delta ?? params.text ?? ''),
        tokens: typeof params.tokens === 'number' ? params.tokens : undefined
      });
      return;
    }

    if (msg.method === 'item/started' || msg.method === 'tool.started') {
      runState.onEvent({
        type: 'tool.started',
        tool: String(params.tool ?? params.name ?? params.itemType ?? 'codex_tool'),
        args: (params.args as Record<string, unknown> | undefined) ?? {}
      });
      return;
    }

    if (msg.method === 'item/completed' || msg.method === 'tool.completed') {
      runState.onEvent({
        type: 'tool.completed',
        tool: String(params.tool ?? params.name ?? params.itemType ?? 'codex_tool'),
        ok: params.ok !== false && params.status !== 'failed',
        errorSignature:
          typeof params.errorSignature === 'string' ? params.errorSignature : undefined,
        tokens: typeof params.tokens === 'number' ? params.tokens : undefined
      });
      return;
    }

    if (msg.method === 'turn/completed' || msg.method === 'completed') {
      runState.terminated = true;
      this.runs.delete(runState.handle.runId);
      runState.onEvent({
        type: 'completed',
        summary: String(params.summary ?? 'Codex turn completed'),
        tokens: typeof params.tokens === 'number' ? params.tokens : undefined
      });
      void terminateProcessGroup(runState.child, 500);
      return;
    }

    if (msg.method === 'turn/failed' || msg.method === 'failed') {
      runState.terminated = true;
      this.runs.delete(runState.handle.runId);
      runState.onEvent({
        type: 'failed',
        errorCode: String(params.errorCode ?? 'CODEX_TURN_FAILED'),
        message: String(params.message ?? 'Codex turn failed'),
        errorSignature:
          typeof params.errorSignature === 'string' ? params.errorSignature : undefined
      });
      void terminateProcessGroup(runState.child, 500);
      return;
    }

    if (msg.method === 'turn/cancelled' || msg.method === 'cancelled') {
      runState.terminated = true;
      this.runs.delete(runState.handle.runId);
      runState.onEvent({
        type: 'cancelled',
        reason: String(params.reason ?? 'Codex turn cancelled')
      });
      void terminateProcessGroup(runState.child, 500);
    }
  }
}
