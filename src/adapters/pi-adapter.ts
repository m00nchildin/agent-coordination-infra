import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import readline from 'node:readline';
import { AppError, type ApprovalDecision } from '../protocol/types.js';
import type {
  AdapterCapabilities,
  AdapterEvent,
  AdapterHandle,
  AgentAdapter,
  RunExecutionSpec
} from './types.js';

interface ActivePiRun {
  handle: AdapterHandle;
  child: ChildProcessWithoutNullStreams;
  onEvent: (event: AdapterEvent) => void;
  terminated: boolean;
  cancelled: boolean;
  stderrLines: string[];
}

function killProcessGroup(child: ChildProcessWithoutNullStreams, gracePeriodMs: number): Promise<void> {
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
          // Negative PID signals the entire detached process group (-pgid)
          process.kill(-child.pid, sig);
        } else if (process.platform === 'win32' && child.pid) {
          execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], () => undefined);
        } else {
          child.kill(sig);
        }
      } catch {
        // Already exited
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
 * JSONL subprocess adapter for Pi RPC mode (`pi --mode rpc`).
 * Runs each invocation in its own POSIX process group (`-pgid`) so cancellation
 * cleanly reaps the agent and any spawned child processes.
 */
export class PiAdapter implements AgentAdapter {
  public readonly name = 'pi';
  public readonly capabilities: AdapterCapabilities = {
    supportsNativeApproval: false,
    supportsSteer: true,
    supportsResume: false,
    supportsCancel: true
  };

  private readonly runs = new Map<string, ActivePiRun>();

  public async start(
    spec: RunExecutionSpec,
    onEvent: (event: AdapterEvent) => void
  ): Promise<AdapterHandle> {
    const command = String(spec.adapterConfig.command ?? process.env.PI_BIN ?? 'pi');
    const args = Array.isArray(spec.adapterConfig.args)
      ? spec.adapterConfig.args.map(String)
      : ['--mode', 'rpc'];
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

    const runState: ActivePiRun = {
      handle,
      child,
      onEvent,
      terminated: false,
      cancelled: false,
      stderrLines: []
    };
    this.runs.set(spec.runId, runState);

    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed || runState.terminated) return;
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        this.handleJsonlEvent(runState, parsed);
      } catch {
        // Ignore non-JSON log lines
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
      this.runs.delete(spec.runId);
      if (!runState.cancelled) {
        onEvent({
          type: 'failed',
          errorCode: 'PI_SPAWN_ERROR',
          message: err.message,
          errorSignature: 'ERR_PI_SPAWN'
        });
      }
    });

    child.on('exit', (code, signal) => {
      rl.close();
      errRl.close();
      if (runState.terminated) return;
      runState.terminated = true;
      this.runs.delete(spec.runId);
      if (!runState.cancelled) {
        if (code === 0) {
          onEvent({ type: 'completed', summary: 'Pi process exited cleanly' });
        } else {
          onEvent({
            type: 'failed',
            errorCode: 'PI_PROCESS_EXITED',
            message:
              runState.stderrLines.join('\n') ||
              `Pi exited with code=${code} signal=${signal}`,
            errorSignature: `ERR_PI_EXIT_${code ?? signal ?? 'UNKNOWN'}`
          });
        }
      }
    });

    this.writeJsonl(runState, {
      type: 'prompt',
      message: spec.prompt,
      taskId: spec.taskId,
      runId: spec.runId,
      cwd
    });

    return handle;
  }

  public async steer(handle: AdapterHandle, message: string): Promise<void> {
    const runState = this.runs.get(handle.runId);
    if (!runState || runState.terminated) return;
    this.writeJsonl(runState, {
      type: 'steer',
      message
    });
  }

  public async respondApproval(
    _handle: AdapterHandle,
    _approvalId: string,
    _decision: ApprovalDecision
  ): Promise<void> {
    throw new AppError(
      400,
      'APPROVAL_NOT_SUPPORTED',
      'PiAdapter does not support native approval callbacks'
    );
  }

  public async cancel(handle: AdapterHandle, gracePeriodMs = 1500): Promise<void> {
    const runState = this.runs.get(handle.runId);
    if (!runState) return;
    runState.cancelled = true;
    runState.terminated = true;
    this.runs.delete(handle.runId);

    try {
      this.writeJsonl(runState, { type: 'abort' });
    } catch {
      // ignore if stdin closed
    }

    await killProcessGroup(runState.child, gracePeriodMs);
  }

  public async dispose(handle: AdapterHandle): Promise<void> {
    await this.cancel(handle, 800);
  }

  public getActiveRunCount(): number {
    return this.runs.size;
  }

  private writeJsonl(runState: ActivePiRun, payload: Record<string, unknown>): void {
    if (!runState.child.stdin.writable) return;
    runState.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private handleJsonlEvent(runState: ActivePiRun, msg: Record<string, unknown>): void {
    const type = String(msg.type ?? '');

    if (type === 'message_update' || type === 'text_delta' || type === 'message.delta') {
      const delta = String(msg.delta ?? msg.text ?? '');
      runState.onEvent({
        type: 'message.delta',
        text: delta,
        tokens: typeof msg.tokens === 'number' ? msg.tokens : undefined
      });
      return;
    }

    if (type === 'tool_execution_start' || type === 'tool.started') {
      runState.onEvent({
        type: 'tool.started',
        tool: String(msg.toolName ?? msg.tool ?? 'pi_tool'),
        args: (msg.args as Record<string, unknown> | undefined) ?? {}
      });
      return;
    }

    if (type === 'tool_execution_end' || type === 'tool.completed') {
      const ok = msg.isError === true ? false : msg.ok !== false;
      runState.onEvent({
        type: 'tool.completed',
        tool: String(msg.toolName ?? msg.tool ?? 'pi_tool'),
        ok,
        errorSignature:
          typeof msg.errorSignature === 'string' ? msg.errorSignature : undefined,
        tokens: typeof msg.tokens === 'number' ? msg.tokens : undefined
      });
      return;
    }

    if (type === 'agent_end' || type === 'completed') {
      runState.terminated = true;
      this.runs.delete(runState.handle.runId);
      runState.onEvent({
        type: 'completed',
        summary: String(msg.summary ?? 'Pi run completed'),
        tokens: typeof msg.tokens === 'number' ? msg.tokens : undefined
      });
      void killProcessGroup(runState.child, 500);
      return;
    }

    if (type === 'error' || type === 'failed') {
      runState.terminated = true;
      this.runs.delete(runState.handle.runId);
      runState.onEvent({
        type: 'failed',
        errorCode: String(msg.errorCode ?? 'PI_AGENT_ERROR'),
        message: String(msg.message ?? 'Pi agent error'),
        errorSignature:
          typeof msg.errorSignature === 'string' ? msg.errorSignature : undefined
      });
      void killProcessGroup(runState.child, 500);
      return;
    }

    if (type === 'aborted' || type === 'cancelled') {
      runState.terminated = true;
      this.runs.delete(runState.handle.runId);
      runState.onEvent({
        type: 'cancelled',
        reason: String(msg.reason ?? 'Pi run aborted')
      });
      void killProcessGroup(runState.child, 500);
    }
  }
}
