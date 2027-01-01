import crypto from 'node:crypto';
import type { GaplessEventBus } from '../events/event-bus.js';
import {
  REMOTE_TOOL_LIMITS,
  type RemoteCatalogItem,
  type RemoteToolErrorCode,
  type RemoteToolOp,
  type ToolResultFrame
} from '../protocol/remote-tools.js';
import type { CoordinationStore } from '../store/database.js';
import type { RemoteWsNodeTransport } from '../transport/remote-ws-transport.js';
import {
  PolicyEngine,
  hasHighRiskSecret,
  redactSensitiveText,
  type CallerIdentity
} from './policy-engine.js';

export interface RemoteToolRouterOptions {
  hmacSecret?: string;
  defaultTimeoutMs?: number;
  perMinuteLimit?: number;
  dailyBytesLimit?: number;
  maxNodeConcurrency?: number;
  maxPrincipalConcurrency?: number;
}

export type RemoteToolInvokeResponse =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; errorCode: RemoteToolErrorCode; message: string; requestId?: string };

interface InflightEntry {
  requestId: string;
  nodeId: string;
  connectionId: string;
  targetId: string;
  op: RemoteToolOp;
  workflowId?: string;
  startedAt: number;
  timer: NodeJS.Timeout;
  promise: Promise<RemoteToolInvokeResponse>;
  resolve: (res: RemoteToolInvokeResponse) => void;
  dedupKey?: string;
  argsHmac?: string;
  waiters: number;
}

/**
 * Control-plane router for v0.4 Remote Read-Only MCP Tools.
 * Enforces:
 * - Pre-authorized deny-by-default targets (no fallback to coord_ask_agent / empty approval runs)
 * - Per-call & pre-response authorization re-verification (immediate revocation effect)
 * - Atomic quota reservation & single settlement (per-min rate, daily UTC byte budget, concurrency)
 * - 5-minute HMAC-bound clientRequestId deduplication (coalesce in-flight, no content replay)
 * - Secondary outbound DLP check on Control Plane
 * - Timeout, HTTP disconnect cancellation, and node disconnect cleanup
 */
export class RemoteToolRouter {
  private readonly store: CoordinationStore;
  private readonly eventBus: GaplessEventBus;
  private readonly transport: RemoteWsNodeTransport;
  private readonly policyEngine: PolicyEngine;
  private readonly hmacSecret: string;
  private readonly defaultTimeoutMs: number;
  private readonly perMinuteLimit: number;
  private readonly dailyBytesLimit: number;
  private readonly maxNodeConcurrency: number;
  private readonly maxPrincipalConcurrency: number;

  private readonly inflightByRequestId = new Map<string, InflightEntry>();
  private readonly inflightByDedupKey = new Map<string, InflightEntry>();

  constructor(
    store: CoordinationStore,
    eventBus: GaplessEventBus,
    transport: RemoteWsNodeTransport,
    options: RemoteToolRouterOptions = {}
  ) {
    this.store = store;
    this.eventBus = eventBus;
    this.transport = transport;
    this.policyEngine = new PolicyEngine();
    this.hmacSecret = options.hmacSecret ?? crypto.randomBytes(32).toString('hex');
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? REMOTE_TOOL_LIMITS.DEFAULT_TIMEOUT_MS;
    this.perMinuteLimit = options.perMinuteLimit ?? REMOTE_TOOL_LIMITS.DEFAULT_PER_MINUTE_LIMIT;
    this.dailyBytesLimit = options.dailyBytesLimit ?? REMOTE_TOOL_LIMITS.DEFAULT_DAILY_BYTES_LIMIT;
    this.maxNodeConcurrency =
      options.maxNodeConcurrency ?? REMOTE_TOOL_LIMITS.DEFAULT_MAX_NODE_CONCURRENCY;
    this.maxPrincipalConcurrency =
      options.maxPrincipalConcurrency ?? REMOTE_TOOL_LIMITS.DEFAULT_MAX_PRINCIPAL_CONCURRENCY;

    this.transport.onToolResult((nodeId, frame) => {
      this.handleToolResult(nodeId, frame);
    });
    this.transport.onNodeDisconnected((nodeId, connectionId) => {
      this.handleNodeDisconnected(nodeId, connectionId);
    });
  }

  public startupReconcile(): string[] {
    return this.store.reconcileInterruptedRemoteToolCalls();
  }

  /**
   * Lists only authorized AND currently online remote tool targets for `caller`.
   * Never exposes disk paths.
   */
  public listAuthorizedCatalog(caller: CallerIdentity, query?: string): RemoteCatalogItem[] {
    const targets = this.store.listRemoteToolTargets();
    const q = query?.trim().toLowerCase();
    const items: RemoteCatalogItem[] = [];

    for (const target of targets) {
      const auth = this.policyEngine.authorizeRemoteToolTarget(caller, target);
      if (!auth.allowed) continue;

      const conn = this.transport.getConnectedWorker(target.node_id);
      if (!conn || !conn.remoteTools) continue;
      if (!conn.remoteTools.repoIds.includes(target.repo_id)) continue;

      let targetOps: RemoteToolOp[] = [];
      try {
        targetOps = JSON.parse(target.allowed_ops_json) as RemoteToolOp[];
      } catch {
        continue;
      }
      // Effective ops = intersection of control plane target policy and worker local repo ops
      const effectiveOps = targetOps.filter((op) => conn.remoteTools!.ops.includes(op));
      if (effectiveOps.length === 0) continue;

      if (
        q &&
        !target.id.toLowerCase().includes(q) &&
        !target.description.toLowerCase().includes(q)
      ) {
        continue;
      }

      items.push({
        targetId: target.id,
        description: target.description,
        ownerUid: target.owner_uid,
        allowedOps: effectiveOps,
        policyVersion: target.policy_version,
        limits: {
          maxBytesPerCall: target.max_bytes_per_call,
          maxListEntries: REMOTE_TOOL_LIMITS.MAX_LIST_ENTRIES,
          maxSearchMatches: REMOTE_TOOL_LIMITS.MAX_SEARCH_MATCHES,
          maxReadLines: REMOTE_TOOL_LIMITS.MAX_READ_LINES
        }
      });
    }

    return items;
  }

  public async invoke(params: {
    caller: CallerIdentity;
    tokenVerify?: () => boolean;
    targetId: string;
    op: RemoteToolOp;
    args: Record<string, unknown>;
    clientRequestId?: string;
    workflowId?: string;
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<RemoteToolInvokeResponse> {
    const { caller, targetId, op, args, clientRequestId, workflowId } = params;
    const argsHmac = this.computeArgsHmac(targetId, op, args);
    const dedupKey = clientRequestId ? `${caller.principalId}:${clientRequestId}` : undefined;

    // 1. Pre-check target & authorization (re-checked on every invocation)
    const target = this.store.getRemoteToolTarget(targetId);
    if (!target) {
      const reqId = `rt-${crypto.randomUUID().slice(0, 12)}`;
      this.store.recordDeniedRemoteToolCall({
        requestId: reqId,
        principalId: caller.principalId,
        team: caller.team ?? 'default',
        clientRequestId,
        argsHmac,
        targetId,
        op,
        workflowId,
        policyVersion: 0,
        errorCode: 'ACCESS_DENIED'
      });
      return { ok: false, errorCode: 'ACCESS_DENIED', message: 'Target is not authorized or unavailable', requestId: reqId };
    }

    const auth = this.policyEngine.authorizeRemoteToolTarget(caller, target, op);
    if (!auth.allowed) {
      const reqId = `rt-${crypto.randomUUID().slice(0, 12)}`;
      this.store.recordDeniedRemoteToolCall({
        requestId: reqId,
        principalId: caller.principalId,
        team: caller.team ?? 'default',
        clientRequestId,
        argsHmac,
        targetId,
        nodeId: target.node_id,
        repoId: target.repo_id,
        op,
        workflowId,
        policyVersion: target.policy_version,
        errorCode: 'ACCESS_DENIED'
      });
      return { ok: false, errorCode: 'ACCESS_DENIED', message: auth.reason, requestId: reqId };
    }

    // 2. ClientRequestId deduplication (5-minute window, HMAC-bound)
    if (clientRequestId && dedupKey) {
      const active = this.inflightByDedupKey.get(dedupKey);
      if (active) {
        if (active.argsHmac !== argsHmac) {
          return {
            ok: false,
            errorCode: 'REQUEST_CONFLICT',
            message: `clientRequestId "${clientRequestId}" was already used with different parameters`
          };
        }
        // Coalesce onto in-flight execution; re-verify auth before returning to this waiter
        active.waiters += 1;
        const sharedResult = await active.promise;
        return this.reverifyBeforeReturn(caller, targetId, op, sharedResult, params.tokenVerify);
      }

      const recent = this.store.findRecentRemoteToolCallByClientRequestId(
        caller.principalId,
        clientRequestId
      );
      if (recent) {
        if (recent.args_hmac !== argsHmac) {
          return {
            ok: false,
            errorCode: 'REQUEST_CONFLICT',
            message: `clientRequestId "${clientRequestId}" was already used with different parameters`
          };
        }
        // Completed previously: NEVER replay persisted file content; return status marker + original requestId
        return {
          ok: true,
          data: {
            deduplicated: true,
            requestId: recent.request_id,
            status: recent.status,
            errorCode: recent.error_code,
            note: 'Previous request already completed. Use a new clientRequestId to fetch fresh data.'
          }
        };
      }
    }

    // 3. Verify target worker is online & supports remoteToolsV1 + repo + op
    const worker = this.transport.getConnectedWorker(target.node_id);
    if (!worker || !worker.remoteTools) {
      return {
        ok: false,
        errorCode: 'NODE_OFFLINE',
        message: `Target node "${target.node_id}" is offline or does not support remoteToolsV1`
      };
    }
    if (!worker.remoteTools.repoIds.includes(target.repo_id)) {
      return {
        ok: false,
        errorCode: 'PATH_UNAVAILABLE',
        message: 'Target repository alias is not exposed by worker'
      };
    }
    if (!worker.remoteTools.ops.includes(op)) {
      return {
        ok: false,
        errorCode: 'TOOL_UNSUPPORTED',
        message: `Worker does not support operation "${op}"`
      };
    }

    // 4. Atomic quota reservation & DISPATCHED call record creation
    const requestId = `rt-${crypto.randomUUID().slice(0, 12)}`;
    const maxNodeConcurrency = Math.min(
      this.maxNodeConcurrency,
      worker.remoteTools.maxToolConcurrency
    );

    const reserved = this.store.immediateTx(() =>
      this.store.reserveRemoteToolCallInTx({
        requestId,
        principalId: caller.principalId,
        team: caller.team ?? 'default',
        clientRequestId,
        argsHmac,
        targetId: target.id,
        nodeId: target.node_id,
        repoId: target.repo_id,
        op,
        workflowId,
        policyVersion: target.policy_version,
        requestedMaxBytes: target.max_bytes_per_call,
        perMinuteLimit: this.perMinuteLimit,
        dailyBytesLimit: this.dailyBytesLimit,
        maxNodeConcurrency,
        maxPrincipalConcurrency: this.maxPrincipalConcurrency
      })
    );

    if (!reserved.ok) {
      this.store.recordDeniedRemoteToolCall({
        requestId,
        principalId: caller.principalId,
        team: caller.team ?? 'default',
        clientRequestId,
        argsHmac,
        targetId: target.id,
        nodeId: target.node_id,
        repoId: target.repo_id,
        op,
        workflowId,
        policyVersion: target.policy_version,
        errorCode: reserved.errorCode
      });
      return {
        ok: false,
        errorCode: reserved.errorCode,
        message: reserved.message,
        requestId
      };
    }

    // Emit filtered workflow event if linked to an authorized workflow
    if (workflowId && this.store.getWorkflow(workflowId)) {
      const ev = this.store.immediateTx(() =>
        this.store.appendEventInTx({
          workflowId,
          type: 'remote_tool.started',
          payload: {
            requestId,
            principalId: caller.principalId,
            targetId: target.id,
            nodeId: target.node_id,
            op,
            policyVersion: target.policy_version
          }
        })
      );
      this.eventBus.publish(ev);
    }

    // 5. Register in-flight tracker & dispatch over reverse-WS
    const timeoutMs = params.timeoutMs ?? this.defaultTimeoutMs;
    let resolvePromise!: (res: RemoteToolInvokeResponse) => void;
    const promise = new Promise<RemoteToolInvokeResponse>((resolve) => {
      resolvePromise = resolve;
    });

    const timer = setTimeout(() => {
      this.finishInflight(requestId, {
        status: 'TIMED_OUT',
        errorCode: 'TOOL_TIMEOUT',
        errorMessage: `Remote tool call timed out after ${timeoutMs}ms`,
        scannedBytes: 0,
        sendCancelToWorker: true,
        cancelReason: 'TIMEOUT'
      });
    }, timeoutMs);
    timer.unref?.();

    const entry: InflightEntry = {
      requestId,
      nodeId: target.node_id,
      connectionId: worker.connectionId,
      targetId: target.id,
      op,
      workflowId,
      startedAt: Date.now(),
      timer,
      promise,
      resolve: resolvePromise,
      dedupKey,
      argsHmac,
      waiters: 1
    };

    this.inflightByRequestId.set(requestId, entry);
    if (dedupKey) {
      this.inflightByDedupKey.set(dedupKey, entry);
    }

    const onAbort = () => {
      this.finishInflight(requestId, {
        status: 'CANCELLED',
        errorCode: 'TOOL_CANCELLED',
        errorMessage: 'Client disconnected or cancelled the request',
        scannedBytes: 0,
        sendCancelToWorker: true,
        cancelReason: 'CLIENT_CANCELLED'
      });
    };
    if (params.signal) {
      if (params.signal.aborted) {
        onAbort();
      } else {
        params.signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    const sent = this.transport.sendToolInvoke(target.node_id, {
      type: 'tool.invoke',
      requestId,
      connectionId: worker.connectionId,
      repoId: target.repo_id,
      op,
      args,
      timeoutMs,
      maxBytes: reserved.effectiveMaxBytes,
      policyVersion: target.policy_version
    });

    if (!sent) {
      this.finishInflight(requestId, {
        status: 'FAILED',
        errorCode: 'NODE_OFFLINE',
        errorMessage: `Target node "${target.node_id}" disconnected during dispatch`,
        scannedBytes: 0,
        sendCancelToWorker: false
      });
    }

    const outcome = await promise;
    if (params.signal) {
      params.signal.removeEventListener('abort', onAbort);
    }

    // 6. Re-verify authorization & token revocation BEFORE delivering result to A
    return this.reverifyBeforeReturn(caller, targetId, op, outcome, params.tokenVerify);
  }

  private reverifyBeforeReturn(
    caller: CallerIdentity,
    targetId: string,
    op: RemoteToolOp,
    outcome: RemoteToolInvokeResponse,
    tokenVerify?: () => boolean
  ): RemoteToolInvokeResponse {
    if (!outcome.ok) return outcome;
    if (tokenVerify && !tokenVerify()) {
      return {
        ok: false,
        errorCode: 'ACCESS_DENIED',
        message: 'Client credential was revoked or expired before response delivery'
      };
    }
    const freshTarget = this.store.getRemoteToolTarget(targetId);
    if (!freshTarget) {
      return {
        ok: false,
        errorCode: 'ACCESS_DENIED',
        message: 'Target authorization was removed before response delivery'
      };
    }
    const recheck = this.policyEngine.authorizeRemoteToolTarget(caller, freshTarget, op);
    if (!recheck.allowed) {
      return {
        ok: false,
        errorCode: 'ACCESS_DENIED',
        message: `Authorization revoked: ${recheck.reason}`
      };
    }
    return outcome;
  }

  private handleToolResult(nodeId: string, frame: ToolResultFrame): void {
    const entry = this.inflightByRequestId.get(frame.requestId);
    if (!entry) return;
    // Strict nodeId + connectionId binding: drop late or mismatched responses
    if (entry.nodeId !== nodeId || entry.connectionId !== frame.connectionId) return;

    if (!frame.ok) {
      this.finishInflight(frame.requestId, {
        status: frame.errorCode === 'TOOL_CANCELLED' ? 'CANCELLED' : 'FAILED',
        errorCode: frame.errorCode ?? 'INTERNAL_ERROR',
        errorMessage: frame.errorMessage ?? 'Remote tool failed',
        scannedBytes: frame.scannedBytes ?? 0,
        elapsedMs: frame.elapsedMs,
        sendCancelToWorker: false
      });
      return;
    }

    // Secondary Control-Plane DLP check & redaction on returned data
    const sanitized = this.secondaryDlpCheck(frame.data ?? {});
    if (sanitized.blocked) {
      this.finishInflight(frame.requestId, {
        status: 'FAILED',
        errorCode: 'HIGH_RISK_SECRET_BLOCKED',
        errorMessage: 'Control plane DLP blocked high-risk secret in tool output',
        scannedBytes: frame.scannedBytes ?? 0,
        elapsedMs: frame.elapsedMs,
        sendCancelToWorker: false
      });
      return;
    }

    const enrichedData: Record<string, unknown> = {
      requestId: frame.requestId,
      ...sanitized.data
    };
    const returnedBytes = Buffer.byteLength(JSON.stringify(enrichedData), 'utf8');

    this.finishInflight(frame.requestId, {
      status: 'SUCCEEDED',
      data: enrichedData,
      scannedBytes: frame.scannedBytes ?? 0,
      returnedBytes,
      elapsedMs: frame.elapsedMs,
      sendCancelToWorker: false
    });
  }

  private handleNodeDisconnected(nodeId: string, connectionId: string): void {
    for (const [reqId, entry] of [...this.inflightByRequestId.entries()]) {
      if (entry.nodeId === nodeId && entry.connectionId === connectionId) {
        this.finishInflight(reqId, {
          status: 'FAILED',
          errorCode: 'NODE_OFFLINE',
          errorMessage: `Worker "${nodeId}" disconnected while executing tool`,
          scannedBytes: 0,
          sendCancelToWorker: false
        });
      }
    }
  }

  private finishInflight(
    requestId: string,
    opts: {
      status: 'SUCCEEDED' | 'FAILED' | 'TIMED_OUT' | 'CANCELLED';
      data?: Record<string, unknown>;
      errorCode?: RemoteToolErrorCode;
      errorMessage?: string;
      scannedBytes: number;
      returnedBytes?: number;
      elapsedMs?: number;
      sendCancelToWorker: boolean;
      cancelReason?: string;
    }
  ): void {
    const entry = this.inflightByRequestId.get(requestId);
    if (!entry) return;

    clearTimeout(entry.timer);
    this.inflightByRequestId.delete(requestId);
    if (entry.dedupKey && this.inflightByDedupKey.get(entry.dedupKey) === entry) {
      this.inflightByDedupKey.delete(entry.dedupKey);
    }

    if (opts.sendCancelToWorker) {
      this.transport.sendToolCancel(entry.nodeId, {
        type: 'tool.cancel',
        requestId,
        connectionId: entry.connectionId,
        reason: opts.cancelReason ?? opts.status
      });
    }

    const elapsedMs = opts.elapsedMs ?? Date.now() - entry.startedAt;
    const returnedBytes = opts.returnedBytes ?? 0;

    // Single atomic settlement guarded by settled = 0
    const settled = this.store.settleRemoteToolCall({
      requestId,
      status: opts.status,
      elapsedMs,
      scannedBytes: opts.scannedBytes,
      returnedBytes,
      errorCode: opts.errorCode ?? null
    });

    if (settled.settledNow && entry.workflowId && this.store.getWorkflow(entry.workflowId)) {
      const ev = this.store.immediateTx(() =>
        this.store.appendEventInTx({
          workflowId: entry.workflowId!,
          type: 'remote_tool.finished',
          payload: {
            requestId,
            targetId: entry.targetId,
            nodeId: entry.nodeId,
            op: entry.op,
            status: opts.status,
            elapsedMs,
            scannedBytes: opts.scannedBytes,
            returnedBytes,
            errorCode: opts.errorCode ?? null
          }
        })
      );
      this.eventBus.publish(ev);
    }

    if (opts.status === 'SUCCEEDED' && opts.data) {
      entry.resolve({ ok: true, data: opts.data });
    } else {
      entry.resolve({
        ok: false,
        errorCode: opts.errorCode ?? 'INTERNAL_ERROR',
        message: opts.errorMessage ?? 'Remote tool failed',
        requestId
      });
    }
  }

  private secondaryDlpCheck(
    data: Record<string, unknown>
  ): { blocked: boolean; data: Record<string, unknown> } {
    let blocked = false;
    let anyRedacted = false;

    const scrub = (val: unknown): unknown => {
      if (typeof val === 'string') {
        if (hasHighRiskSecret(val)) {
          blocked = true;
          return '';
        }
        const dlp = redactSensitiveText(val);
        if (dlp.findings.length > 0) anyRedacted = true;
        return dlp.redacted;
      }
      if (Array.isArray(val)) {
        return val.map(scrub);
      }
      if (val && typeof val === 'object') {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
          out[k] = scrub(v);
        }
        return out;
      }
      return val;
    };

    const scrubbed = scrub(data) as Record<string, unknown>;
    if (anyRedacted && 'redacted' in scrubbed) {
      scrubbed.redacted = true;
    }
    return { blocked, data: scrubbed };
  }

  private computeArgsHmac(targetId: string, op: string, args: Record<string, unknown>): string {
    const canonical = this.canonicalize({ targetId, op, args });
    return crypto.createHmac('sha256', this.hmacSecret).update(canonical).digest('hex');
  }

  private canonicalize(val: unknown): string {
    if (val === null || typeof val !== 'object') return JSON.stringify(val);
    if (Array.isArray(val)) return `[${val.map((v) => this.canonicalize(v)).join(',')}]`;
    const entries = Object.entries(val as Record<string, unknown>).sort(([a], [b]) =>
      a.localeCompare(b)
    );
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${this.canonicalize(v)}`).join(',')}}`;
  }
}
