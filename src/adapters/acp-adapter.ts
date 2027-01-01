import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { AppError, type ApprovalDecision } from '../protocol/types.js';
import { isSensitiveFilename } from '../runtime/policy-engine.js';
import { terminateProcessTree } from './process-utils.js';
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

interface PendingAcpPermission {
  rpcId: string | number;
  options: Array<{ optionId: string; kind?: string; name?: string }>;
}

interface ActiveAcpRun {
  handle: AdapterHandle;
  child: ChildProcessWithoutNullStreams;
  cwd: string;
  readOnly: boolean;
  allowedPaths: string[];
  onEvent: (event: AdapterEvent) => void;
  pendingRequests: Map<string | number, PendingRpcRequest>;
  pendingPermissions: Map<string, PendingAcpPermission>;
  nextRequestId: number;
  sessionId?: string;
  cleanup?: Promise<void>;
  terminated: boolean;
  cancelled: boolean;
  stderrLines: string[];
}

/**
 * Universal Agent Client Protocol (ACP) JSON-RPC 2.0 Adapter over stdio.
 * Connects any ACP-compliant coding agent (Gemini CLI ACP, Zed ACP agents, Goose,
 * Claude Code / Codex ACP bridges, OpenCode, etc.) to the Coordination Control Plane.
 *
 * Implements:
 * - `initialize`, optional `authenticate`, `session/new` or `session/load`, `session/prompt`, `session/cancel`
 * - Streaming `session/update` notifications (`agent_message_chunk`, `tool_call`, `tool_call_update`)
 * - Bidirectional `session/request_permission` mapped to Control Plane Approvals
 * - Workspace-jailed `fs/read_text_file` and `fs/write_text_file` callbacks
 */
export class AcpAdapter implements AgentAdapter {
  public readonly name: string;
  public readonly capabilities: AdapterCapabilities = {
    supportsNativeApproval: true,
    supportsSteer: true,
    supportsResume: true,
    supportsCancel: true
  };

  private readonly defaultCommand?: string;
  private readonly defaultArgs?: string[];
  private readonly runs = new Map<string, ActiveAcpRun>();

  constructor(name = 'acp', defaults?: { command?: string; args?: string[] }) {
    this.name = name;
    this.defaultCommand = defaults?.command;
    this.defaultArgs = defaults?.args;
  }

  public async start(
    spec: RunExecutionSpec,
    onEvent: (event: AdapterEvent) => void
  ): Promise<AdapterHandle> {
    const command = String(
      spec.adapterConfig.command ?? this.defaultCommand ?? process.env.ACP_AGENT_BIN ?? ''
    );
    if (!command) {
      throw new AppError(
        400,
        'ACP_COMMAND_REQUIRED',
        'AcpAdapter requires adapterConfig.command (or ACP_AGENT_BIN env var)'
      );
    }

    const args = Array.isArray(spec.adapterConfig.args)
      ? spec.adapterConfig.args.map(String)
      : (this.defaultArgs ?? []);
    const cwd = path.resolve(String(spec.worktreePath ?? spec.adapterConfig.cwd ?? process.cwd()));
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

    const readOnly = spec.adapterConfig.readOnly === true;
    const allowedPaths = Array.isArray(spec.adapterConfig.allowedPaths)
      ? spec.adapterConfig.allowedPaths.map((x) => String(x).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')).filter(Boolean)
      : [];

    const runState: ActiveAcpRun = {
      handle,
      child,
      cwd,
      readOnly,
      allowedPaths,
      onEvent,
      pendingRequests: new Map(),
      pendingPermissions: new Map(),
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
          errorCode: 'ACP_SPAWN_ERROR',
          message: err.message,
          errorSignature: 'ERR_ACP_SPAWN'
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
        new Error(`ACP agent exited unexpectedly (code=${code}, signal=${signal})`)
      );
      this.runs.delete(spec.runId);
      if (!runState.cancelled) {
        onEvent({
          type: 'failed',
          errorCode: 'ACP_PROCESS_EXITED',
          message:
            runState.stderrLines.join('\n') ||
            `ACP agent exited unexpectedly (code=${code}, signal=${signal})`,
          errorSignature: `ERR_ACP_EXIT_${code ?? signal ?? 'UNKNOWN'}`
        });
      }
    });

    try {
      const allowFs = spec.adapterConfig.enableFsCallbacks !== false;
      await this.sendRequest(runState, 'initialize', {
        protocolVersion: Number(spec.adapterConfig.protocolVersion ?? 1),
        clientInfo: { name: 'agent-coordination-infra', version: '0.2.0' },
        clientCapabilities: {
          fs: { readTextFile: allowFs, writeTextFile: allowFs && !readOnly },
          terminal: false
        }
      });

      if (typeof spec.adapterConfig.authMethodId === 'string') {
        await this.sendRequest(runState, 'authenticate', {
          methodId: spec.adapterConfig.authMethodId
        });
      }

      const mcpServers = Array.isArray(spec.adapterConfig.mcpServers)
        ? spec.adapterConfig.mcpServers
        : [];
      const resumeSessionId =
        typeof spec.adapterConfig.providerSessionId === 'string'
          ? spec.adapterConfig.providerSessionId
          : undefined;

      if (resumeSessionId) {
        const loaded = await this.sendRequest(runState, 'session/load', {
          sessionId: resumeSessionId,
          cwd,
          mcpServers
        });
        runState.sessionId = String(loaded.sessionId ?? resumeSessionId);
      } else {
        const created = await this.sendRequest(runState, 'session/new', {
          cwd,
          mcpServers
        });
        runState.sessionId = String(created.sessionId ?? `acp-${crypto.randomUUID().slice(0, 8)}`);
      }
      handle.providerSessionId = runState.sessionId;

      // Kick off `session/prompt` asynchronously:
      // In ACP v1, `session/prompt` resolves when the turn finishes with `{ stopReason }`.
      void this.sendRequest(
        runState,
        'session/prompt',
        {
          sessionId: runState.sessionId,
          prompt: [{ type: 'text', text: spec.prompt }],
          idempotencyKey: spec.runId
        },
        Number(spec.adapterConfig.turnTimeoutMs ?? 30 * 60 * 1000)
      )
        .then((res) => {
          if (runState.terminated || runState.cancelled) return;
          const stopReason = typeof res.stopReason === 'string' ? res.stopReason : undefined;
          // If stopReason is present (ACP v1 end-of-turn response), finalize the run
          if (stopReason !== undefined) {
            if (stopReason === 'cancelled') {
              return this.finishRun(runState, { type: 'cancelled', reason: 'ACP session cancelled' });
            }
            return this.finishRun(runState, {
              type: 'completed',
              summary: `ACP turn completed (stopReason=${stopReason})`,
              tokens: typeof res.tokens === 'number' ? res.tokens : undefined
            });
          }
        })
        .catch((err) => {
          if (runState.terminated || runState.cancelled) return;
          return this.finishRun(runState, {
            type: 'failed',
            errorCode: 'ACP_PROMPT_FAILED',
            message: err instanceof Error ? err.message : String(err),
            errorSignature: 'ERR_ACP_PROMPT'
          });
        });
    } catch (err) {
      await this.cancel(handle, 500);
      throw err instanceof AppError
        ? err
        : new AppError(
            502,
            'ACP_HANDSHAKE_FAILED',
            err instanceof Error ? err.message : String(err)
          );
    }

    return handle;
  }

  public async steer(handle: AdapterHandle, message: string): Promise<void> {
    const runState = this.runs.get(handle.runId);
    if (!runState || runState.terminated || !runState.sessionId) return;
    // Send steering guidance as a follow-up prompt notification/request on the active ACP session
    this.sendRaw(runState, {
      jsonrpc: '2.0',
      id: runState.nextRequestId++,
      method: 'session/prompt',
      params: {
        sessionId: runState.sessionId,
        prompt: [{ type: 'text', text: message }]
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

    const pending = runState.pendingPermissions.get(approvalId);
    if (!pending) return;
    runState.pendingPermissions.delete(approvalId);

    const preferredOption =
      decision === 'APPROVED'
        ? pending.options.find((o) => o.kind === 'allow_once' || o.kind === 'allow_always') ??
          pending.options[0]
        : pending.options.find((o) => o.kind === 'reject_once' || o.kind === 'reject_always');

    const outcome = preferredOption
      ? { outcome: 'selected', optionId: preferredOption.optionId }
      : { outcome: 'cancelled' };

    this.sendRaw(runState, {
      jsonrpc: '2.0',
      id: pending.rpcId,
      result: { outcome }
    });
  }

  private async finishRun(runState: ActiveAcpRun, event: AdapterEvent): Promise<void> {
    if (runState.terminated) return;
    runState.terminated = true;
    this.rejectPendingRequests(runState, new Error('ACP turn ended'));
    // A terminal event lets callers remove the workspace immediately, including on Windows.
    runState.cleanup = terminateProcessTree(runState.child, 500);
    await runState.cleanup;
    this.runs.delete(runState.handle.runId);
    runState.onEvent(event);
  }

  public async cancel(handle: AdapterHandle, gracePeriodMs = 1500): Promise<void> {
    const runState = this.runs.get(handle.runId);
    if (!runState) return;
    if (runState.cleanup) return runState.cleanup;
    runState.cancelled = true;
    runState.terminated = true;

    try {
      if (runState.sessionId) {
        this.sendRaw(runState, {
          jsonrpc: '2.0',
          method: 'session/cancel',
          params: { sessionId: runState.sessionId }
        });
      }
    } catch {
      // ignore closed stdin
    }

    this.rejectPendingRequests(runState, new Error('ACP run cancelled'));
    runState.cleanup = terminateProcessTree(runState.child, gracePeriodMs);
    await runState.cleanup;
    this.runs.delete(handle.runId);
  }

  public async dispose(handle: AdapterHandle): Promise<void> {
    await this.cancel(handle, 800);
  }

  public getActiveRunCount(): number {
    return this.runs.size;
  }

  private sendRaw(runState: ActiveAcpRun, payload: Record<string, unknown>): void {
    if (!runState.child.stdin.writable) return;
    runState.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private sendRequest(
    runState: ActiveAcpRun,
    method: string,
    params: Record<string, unknown>,
    timeoutMs = 15_000
  ): Promise<Record<string, unknown>> {
    const id = runState.nextRequestId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        runState.pendingRequests.delete(id);
        reject(new Error(`ACP JSON-RPC "${method}" timed out after ${timeoutMs}ms`));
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

  private rejectPendingRequests(runState: ActiveAcpRun, err: Error): void {
    for (const pending of runState.pendingRequests.values()) {
      pending.reject(err);
    }
    runState.pendingRequests.clear();
  }

  private resolveSafeWorkspacePath(cwd: string, targetPath: string): string | null {
    const resolved = path.isAbsolute(targetPath)
      ? path.resolve(targetPath)
      : path.resolve(cwd, targetPath);
    const rel = path.relative(cwd, resolved);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      return null;
    }
    return resolved;
  }

  private handleIncomingMessage(runState: ActiveAcpRun, msg: JsonRpcMessage): void {
    // 1. Response to client-initiated request
    if (msg.id !== undefined && !msg.method) {
      const pending = runState.pendingRequests.get(msg.id);
      if (!pending) return;
      runState.pendingRequests.delete(msg.id);
      if (msg.error) {
        pending.reject(new Error(msg.error.message ?? `ACP JSON-RPC error ${msg.error.code ?? -1}`));
      } else {
        pending.resolve(msg.result ?? {});
      }
      return;
    }

    if (!msg.method || runState.terminated) return;
    const params = msg.params ?? {};

    // 2. Agent-to-Client JSON-RPC requests (must send response with matching id)
    if (msg.id !== undefined) {
      if (msg.method === 'session/request_permission') {
        const toolCall = (params.toolCall as Record<string, unknown> | undefined) ?? {};
        const options = Array.isArray(params.options)
          ? (params.options as Array<{ optionId: string; kind?: string; name?: string }>)
          : [];
        const approvalId = String(
          toolCall.toolCallId ?? params.approvalId ?? `acp-apr-${crypto.randomUUID().slice(0, 8)}`
        );
        runState.pendingPermissions.set(approvalId, { rpcId: msg.id, options });
        const actionSummary = String(
          toolCall.title ?? toolCall.kind ?? params.reason ?? 'ACP agent requested tool permission'
        );
        runState.onEvent({
          type: 'approval.required',
          approvalId,
          actionSummary,
          ttlMs: typeof params.ttlMs === 'number' ? params.ttlMs : 60_000
        });
        return;
      }

      if (msg.method === 'fs/read_text_file') {
        const safePath = this.resolveSafeWorkspacePath(runState.cwd, String(params.path ?? ''));
        if (!safePath) {
          this.sendRaw(runState, {
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32001, message: 'Access denied: path outside workspace root' }
          });
          return;
        }
        const relPosix = path.relative(runState.cwd, safePath).replace(/\\/g, '/');
        if (runState.readOnly && isSensitiveFilename(relPosix)) {
          this.sendRaw(runState, {
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32003, message: 'Access denied: sensitive file blocked by read-only policy' }
          });
          return;
        }
        if (
          runState.allowedPaths.length > 0 &&
          !runState.allowedPaths.some((prefix) => relPosix === prefix || relPosix.startsWith(`${prefix}/`))
        ) {
          this.sendRaw(runState, {
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32001, message: 'Access denied: path outside allowed read-only scope' }
          });
          return;
        }
        try {
          const content = fs.readFileSync(safePath, 'utf8');
          this.sendRaw(runState, { jsonrpc: '2.0', id: msg.id, result: { content } });
        } catch (err) {
          this.sendRaw(runState, {
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32002, message: err instanceof Error ? err.message : String(err) }
          });
        }
        return;
      }

      if (msg.method === 'fs/write_text_file') {
        if (runState.readOnly) {
          this.sendRaw(runState, {
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32002, message: 'Access denied: agent is running in read-only sandbox mode' }
          });
          return;
        }
        const safePath = this.resolveSafeWorkspacePath(runState.cwd, String(params.path ?? ''));
        if (!safePath) {
          this.sendRaw(runState, {
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32001, message: 'Access denied: path outside workspace root' }
          });
          return;
        }
        try {
          fs.mkdirSync(path.dirname(safePath), { recursive: true });
          fs.writeFileSync(safePath, String(params.content ?? ''), 'utf8');
          this.sendRaw(runState, { jsonrpc: '2.0', id: msg.id, result: {} });
        } catch (err) {
          this.sendRaw(runState, {
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32002, message: err instanceof Error ? err.message : String(err) }
          });
        }
        return;
      }

      // Unsupported client callback method
      this.sendRaw(runState, {
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: `Unsupported ACP client method: ${msg.method}` }
      });
      return;
    }

    // 3. Notifications (`session/update`)
    if (msg.method === 'session/update') {
      const update = (params.update as Record<string, unknown> | undefined) ?? params;
      const updateKind = String(update.sessionUpdate ?? update.type ?? '');

      if (
        updateKind === 'agent_message_chunk' ||
        updateKind === 'agent_thought_chunk' ||
        updateKind === 'message.delta'
      ) {
        const content = update.content as Record<string, unknown> | undefined;
        const text = String(content?.text ?? update.text ?? update.delta ?? '');
        runState.onEvent({
          type: 'message.delta',
          text,
          tokens: typeof update.tokens === 'number' ? update.tokens : undefined
        });
        return;
      }

      if (updateKind === 'tool_call') {
        runState.onEvent({
          type: 'tool.started',
          tool: String(update.title ?? update.kind ?? update.toolCallId ?? 'acp_tool'),
          args: (update.rawInput as Record<string, unknown> | undefined) ?? {}
        });
        return;
      }

      if (updateKind === 'tool_call_update') {
        const status = String(update.status ?? '');
        if (status === 'completed' || status === 'failed') {
          runState.onEvent({
            type: 'tool.completed',
            tool: String(update.title ?? update.toolCallId ?? 'acp_tool'),
            ok: status === 'completed',
            errorSignature:
              status === 'failed'
                ? String(update.errorSignature ?? 'ERR_ACP_TOOL_FAILED')
                : undefined,
            tokens: typeof update.tokens === 'number' ? update.tokens : undefined
          });
        }
        return;
      }

      if (updateKind === 'turn_completed' || updateKind === 'completed') {
        void this.finishRun(runState, {
          type: 'completed',
          summary: String(update.summary ?? 'ACP session completed'),
          tokens: typeof update.tokens === 'number' ? update.tokens : undefined
        });
      }
    }
  }
}
