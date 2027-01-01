import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import readline from 'node:readline';
import { AppError, type ApprovalDecision } from '../protocol/types.js';
import { terminateProcessTree } from './process-utils.js';
import type {
  AdapterCapabilities,
  AdapterEvent,
  AdapterHandle,
  AgentAdapter,
  RunExecutionSpec
} from './types.js';

interface ActiveClaudeRun {
  handle: AdapterHandle;
  child: ChildProcessWithoutNullStreams;
  onEvent: (event: AdapterEvent) => void;
  bidirectional: boolean;
  terminated: boolean;
  cancelled: boolean;
  stderrLines: string[];
}

/**
 * Headless stream-json adapter for Claude Code CLI (`claude -p --output-format stream-json --verbose`).
 * Captures `session_id` for resume (`--resume`), streams assistant deltas and tool calls,
 * and checks `result.is_error` accurately on completion.
 */
export class ClaudeCodeAdapter implements AgentAdapter {
  public readonly name = 'claude-code';
  public readonly capabilities: AdapterCapabilities = {
    supportsNativeApproval: false,
    supportsSteer: true,
    supportsResume: true,
    supportsCancel: true
  };

  private readonly runs = new Map<string, ActiveClaudeRun>();

  public async start(
    spec: RunExecutionSpec,
    onEvent: (event: AdapterEvent) => void
  ): Promise<AdapterHandle> {
    const command = String(spec.adapterConfig.command ?? process.env.CLAUDE_BIN ?? 'claude');
    const bidirectional = spec.adapterConfig.bidirectional === true;
    const resumeSessionId =
      typeof spec.adapterConfig.providerSessionId === 'string'
        ? spec.adapterConfig.providerSessionId
        : undefined;

    let args: string[];
    if (Array.isArray(spec.adapterConfig.args)) {
      args = spec.adapterConfig.args.map(String);
    } else {
      args = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages'];
      if (bidirectional) {
        args.push('--input-format', 'stream-json');
      }
      if (resumeSessionId) {
        args.push('--resume', resumeSessionId);
      }
      if (!bidirectional) {
        args.push('--', spec.prompt);
      }
    }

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
      pgid: child.pid,
      providerSessionId: resumeSessionId
    };

    const runState: ActiveClaudeRun = {
      handle,
      child,
      onEvent,
      bidirectional,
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
        const msg = JSON.parse(trimmed) as Record<string, unknown>;
        this.handleStreamJson(runState, msg);
      } catch {
        // Ignore malformed lines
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
          errorCode: 'CLAUDE_SPAWN_ERROR',
          message: err.message,
          errorSignature: 'ERR_CLAUDE_SPAWN'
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
          onEvent({ type: 'completed', summary: 'Claude Code exited cleanly' });
        } else {
          onEvent({
            type: 'failed',
            errorCode: 'CLAUDE_PROCESS_EXITED',
            message:
              runState.stderrLines.join('\n') ||
              `Claude Code exited with code=${code} signal=${signal}`,
            errorSignature: `ERR_CLAUDE_EXIT_${code ?? signal ?? 'UNKNOWN'}`
          });
        }
      }
    });

    if (bidirectional && child.stdin.writable) {
      child.stdin.write(
        `${JSON.stringify({
          type: 'user',
          message: { role: 'user', content: spec.prompt }
        })}\n`
      );
    }

    return handle;
  }

  public async steer(handle: AdapterHandle, message: string): Promise<void> {
    const runState = this.runs.get(handle.runId);
    if (!runState || runState.terminated || !runState.child.stdin.writable) return;
    runState.child.stdin.write(
      `${JSON.stringify({
        type: 'user',
        message: { role: 'user', content: message }
      })}\n`
    );
  }

  public async respondApproval(): Promise<void> {
    throw new AppError(
      400,
      'APPROVAL_NOT_SUPPORTED',
      'ClaudeCodeAdapter uses headless print mode without interactive approval callbacks; use AcpAdapter for native approvals'
    );
  }

  public async cancel(handle: AdapterHandle, gracePeriodMs = 1500): Promise<void> {
    const runState = this.runs.get(handle.runId);
    if (!runState) return;
    runState.cancelled = true;
    runState.terminated = true;
    this.runs.delete(handle.runId);
    await terminateProcessTree(runState.child, gracePeriodMs);
  }

  public async dispose(handle: AdapterHandle): Promise<void> {
    await this.cancel(handle, 800);
  }

  public getActiveRunCount(): number {
    return this.runs.size;
  }

  private handleStreamJson(runState: ActiveClaudeRun, msg: Record<string, unknown>): void {
    const type = String(msg.type ?? '');

    if (type === 'system' && msg.subtype === 'init' && typeof msg.session_id === 'string') {
      runState.handle.providerSessionId = msg.session_id;
      return;
    }

    if (type === 'stream_event') {
      const event = msg.event as Record<string, unknown> | undefined;
      const delta = event?.delta as Record<string, unknown> | undefined;
      if (typeof delta?.text === 'string') {
        runState.onEvent({ type: 'message.delta', text: delta.text });
      }
      return;
    }

    if (type === 'assistant') {
      const message = msg.message as Record<string, unknown> | undefined;
      const content = Array.isArray(message?.content)
        ? (message.content as Array<Record<string, unknown>>)
        : [];
      for (const block of content) {
        if (block.type === 'text' && typeof block.text === 'string') {
          runState.onEvent({ type: 'message.delta', text: block.text });
        } else if (block.type === 'tool_use') {
          runState.onEvent({
            type: 'tool.started',
            tool: String(block.name ?? 'claude_tool'),
            args: (block.input as Record<string, unknown> | undefined) ?? {}
          });
        }
      }
      return;
    }

    if (type === 'user') {
      const message = msg.message as Record<string, unknown> | undefined;
      const content = Array.isArray(message?.content)
        ? (message.content as Array<Record<string, unknown>>)
        : [];
      for (const block of content) {
        if (block.type === 'tool_result') {
          const isError = block.is_error === true;
          runState.onEvent({
            type: 'tool.completed',
            tool: String(block.tool_use_id ?? 'claude_tool'),
            ok: !isError,
            errorSignature: isError ? 'ERR_CLAUDE_TOOL' : undefined
          });
        }
      }
      return;
    }

    if (type === 'result') {
      runState.terminated = true;
      this.runs.delete(runState.handle.runId);
      const usage = msg.usage as Record<string, unknown> | undefined;
      const tokens =
        typeof usage?.output_tokens === 'number'
          ? Number(usage.input_tokens ?? 0) + usage.output_tokens
          : undefined;

      if (msg.is_error === true || msg.subtype === 'error') {
        runState.onEvent({
          type: 'failed',
          errorCode: 'CLAUDE_RESULT_ERROR',
          message: String(msg.result ?? msg.error ?? 'Claude Code returned an error result'),
          errorSignature: 'ERR_CLAUDE_RESULT'
        });
      } else {
        runState.onEvent({
          type: 'completed',
          summary: String(msg.result ?? 'Claude Code completed'),
          tokens
        });
      }
      void terminateProcessTree(runState.child, 500);
    }
  }
}
