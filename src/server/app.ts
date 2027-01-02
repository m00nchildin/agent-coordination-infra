import crypto from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';
import { ZodError } from 'zod';
import { registerMcpRoutes, registerRemoteMcpRoutes } from '../mcp/mcp-server.js';
import {
  IssueRemoteClientTokenSchema,
  UpsertRemoteToolTargetSchema
} from '../protocol/remote-tools.js';
import {
  AcquireLeaseSchema,
  AppError,
  ApprovalDecisionSchema,
  ConsultAgentSchema,
  RegisterAgentCardSchema,
  UpsertCallerBudgetSchema,
  CreateTaskSchema,
  CreateWorkflowSchema,
  DispatchRunSchema,
  ForkTaskSchema,
  MailboxEnqueueSchema,
  PublishArtifactSchema,
  WsSubscribeSchema
} from '../protocol/types.js';
import type { CoordinatorRuntime } from '../runtime/coordinator.js';
import { RemoteToolRouter } from '../runtime/remote-tool-router.js';
import type { RemoteWsNodeTransport } from '../transport/remote-ws-transport.js';
import { renderDashboardHtml } from '../ui/dashboard.js';

import { registerPairing, type PairingOptions } from './pairing.js';

export interface ServerOptions {
  pairing?: PairingOptions;
  apiToken?: string;
  /** Optional dedicated per-node tokens: { [nodeId]: token } for /v1/nodes/connect */
  nodeTokens?: Record<string, string>;
  remoteTransport?: RemoteWsNodeTransport;
  remoteToolRouter?: RemoteToolRouter;
}

export async function buildApp(
  runtime: CoordinatorRuntime,
  options: ServerOptions = {}
): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(websocket);

  const tokenToNodeId = new Map<string, string>();
  if (options.nodeTokens) {
    for (const [nodeId, token] of Object.entries(options.nodeTokens)) {
      if (token) tokenToNodeId.set(token, nodeId);
    }
  }

  // Path-dispatched authentication hook:
  // - /mcp/remote uses its own revocable client token verifier (isolated from control-plane routes)
  // - /v1/nodes/connect accepts dedicated per-node tokens OR legacy apiToken
  // - All other routes preserve existing apiToken semantics (and reject /mcp/remote client tokens)
  app.addHook('onRequest', async (req, reply) => {
    const pathname = req.routeOptions.url ?? req.url.split('?')[0];
    if (pathname === '/v1/pairing' || pathname.startsWith('/v1/pairing/')) {
      const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.ip) &&
        /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(req.host);
      if ((!local && !options.apiToken) || req.headers['x-coord-pairing'] !== '1' ||
          (req.headers.origin && req.headers.origin !== req.protocol + '://' + req.host)) {
        return reply.code(403).send({ message: '请从本机控制台或已认证的管理端配对' });
      }
      if (!options.pairing || !options.remoteTransport) {
        return reply.code(503).send({ message: '尚未启用配对，请配置 COORD_PAIR_HOST、COORD_PAIR_CERT 和 COORD_PAIR_KEY 后重启。' });
      }
    }
    if (pathname === '/v1/health' || pathname === '/' || pathname === '/ui') return;

    // /mcp/remote performs its own strict remote-client token verification
    if (pathname === '/mcp/remote') return;

    // /v1/nodes/connect accepts per-node credentials or apiToken
    if (pathname === '/v1/nodes/connect') {
      if (!options.apiToken && tokenToNodeId.size === 0) return;
      const auth = req.headers.authorization;
      if (!auth || !auth.startsWith('Bearer ')) {
        return reply.code(401).send({ code: 'UNAUTHORIZED', message: 'Invalid or missing worker token' });
      }
      const raw = auth.slice('Bearer '.length).trim();
      if (tokenToNodeId.has(raw) || (options.apiToken && raw === options.apiToken)) {
        return;
      }
      return reply.code(401).send({ code: 'UNAUTHORIZED', message: 'Invalid worker credential' });
    }

    // Explicitly block /mcp/remote client tokens from accessing any legacy control-plane route
    const auth = req.headers.authorization;
    if (auth && auth.startsWith('Bearer ')) {
      const raw = auth.slice('Bearer '.length).trim();
      if (raw.startsWith('aci_rt_')) {
        return reply.code(403).send({
          code: 'FORBIDDEN_TOKEN_SCOPE',
          message: 'Remote read-only MCP client tokens may only access POST /mcp/remote'
        });
      }
    }

    if (options.apiToken) {
      if (auth !== `Bearer ${options.apiToken}`) {
        return reply.code(401).send({ code: 'UNAUTHORIZED', message: 'Invalid or missing token' });
      }
    }
  });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof AppError) {
      return reply.code(err.statusCode).send({ code: err.code, message: err.message });
    }
    if (err instanceof ZodError) {
      return reply.code(400).send({
        code: 'VALIDATION_ERROR',
        message: 'Invalid request payload',
        issues: err.issues
      });
    }
    return reply.code(500).send({ code: 'INTERNAL_ERROR', message: 'Unexpected internal error' });
  });

  if (options.pairing && options.remoteTransport) {
    await registerPairing(app, runtime.store, options.remoteTransport, options.pairing, Object.keys(options.nodeTokens ?? {}));
  }

  // Minimal Web Observation Panel
  app.get('/', async (_req, reply) => {
    return reply.type('text/html; charset=utf-8').send(renderDashboardHtml());
  });
  app.get('/ui', async (_req, reply) => {
    return reply.type('text/html; charset=utf-8').send(renderDashboardHtml());
  });

  app.get('/v1/health', async () => ({
    status: 'ok',
    version: '0.5.0',
    mode: 'hybrid-control-plane'
  }));

  app.get('/v1/nodes', async () => {
    return runtime.store.listNodes();
  });

  app.get('/v1/nodes/connect', { websocket: true }, (socket, req) => {
    if (!options.remoteTransport) {
      socket.close(1011, 'Remote worker transport not enabled');
      return;
    }
    let boundNodeId: string | undefined;
    const auth = req.headers.authorization;
    if (auth && auth.startsWith('Bearer ')) {
      const raw = auth.slice('Bearer '.length).trim();
      boundNodeId = tokenToNodeId.get(raw);
    }
    options.remoteTransport.attachWorkerSocket(socket, boundNodeId);
  });

  app.get('/v1/workflows', async () => {
    return runtime.store.listWorkflows(50);
  });

  app.post('/v1/workflows', async (req, reply) => {
    const body = CreateWorkflowSchema.parse(req.body);
    const principalId = String(req.headers['x-principal-id'] ?? 'default');
    const requestId = req.headers['idempotency-key']
      ? String(req.headers['idempotency-key'])
      : undefined;

    const res = runtime.createWorkflow({
      principalId,
      requestId,
      ...body
    });
    return reply.code(res.statusCode).send(res.data);
  });

  app.get<{ Params: { id: string } }>('/v1/workflows/:id', async (req, reply) => {
    const wf = runtime.store.getWorkflow(req.params.id);
    if (!wf) {
      return reply.code(404).send({ code: 'WORKFLOW_NOT_FOUND', message: 'Workflow not found' });
    }
    return wf;
  });

  app.get<{ Params: { id: string } }>('/v1/workflows/:id/graph', async (req, reply) => {
    const graph = runtime.store.getWorkflowGraph(req.params.id);
    if (!graph) {
      return reply.code(404).send({ code: 'WORKFLOW_NOT_FOUND', message: 'Workflow not found' });
    }
    return graph;
  });

  app.get<{ Params: { id: string }; Querystring: { afterSeq?: string; limit?: string } }>(
    '/v1/workflows/:id/events',
    async (req, reply) => {
      const wf = runtime.store.getWorkflow(req.params.id);
      if (!wf) {
        return reply.code(404).send({ code: 'WORKFLOW_NOT_FOUND', message: 'Workflow not found' });
      }
      const afterSeq = Number(req.query.afterSeq ?? 0);
      const limit = Math.min(1000, Number(req.query.limit ?? 500));
      return runtime.store.listEventsAfter(req.params.id, afterSeq, limit);
    }
  );

  app.get<{ Params: { id: string } }>('/v1/workflows/:id/artifacts', async (req, reply) => {
    const wf = runtime.store.getWorkflow(req.params.id);
    if (!wf) {
      return reply.code(404).send({ code: 'WORKFLOW_NOT_FOUND', message: 'Workflow not found' });
    }
    return runtime.store.listArtifacts(req.params.id);
  });

  app.post<{ Params: { id: string } }>('/v1/workflows/:id/artifacts', async (req, reply) => {
    const body = PublishArtifactSchema.parse(req.body);
    const principalId = String(req.headers['x-principal-id'] ?? 'default');
    const requestId = req.headers['idempotency-key']
      ? String(req.headers['idempotency-key'])
      : undefined;

    const sha256 =
      body.sha256 ??
      crypto
        .createHash('sha256')
        .update(body.content ?? body.uri)
        .digest('hex');

    const res = runtime.publishArtifact({
      principalId,
      requestId,
      workflowId: req.params.id,
      taskId: body.taskId,
      runId: body.runId,
      fencingToken: body.fencingToken,
      name: body.name,
      uri: body.uri,
      sha256
    });
    return reply.code(res.statusCode).send(res.data);
  });

  app.get<{ Querystring: { workflowId?: string } }>('/v1/leases', async (req) => {
    return runtime.store.listActiveResourceLeases(req.query.workflowId);
  });

  app.post('/v1/leases', async (req, reply) => {
    const body = AcquireLeaseSchema.parse(req.body);
    const principalId = String(req.headers['x-principal-id'] ?? 'default');
    const requestId = req.headers['idempotency-key']
      ? String(req.headers['idempotency-key'])
      : undefined;

    const res = runtime.acquireResourceLease({
      principalId,
      requestId,
      ...body
    });
    return reply.code(res.statusCode).send(res.data);
  });

  app.delete<{ Params: { key: string }; Querystring: { runId?: string } }>(
    '/v1/leases/:key',
    async (req) => {
      const released = runtime.releaseResourceLease(decodeURIComponent(req.params.key), req.query.runId);
      return { released };
    }
  );

  app.post('/v1/tasks', async (req, reply) => {
    const body = CreateTaskSchema.parse(req.body);
    const principalId = String(req.headers['x-principal-id'] ?? 'default');
    const requestId = req.headers['idempotency-key']
      ? String(req.headers['idempotency-key'])
      : undefined;

    const res = await runtime.createAndDispatchTask({
      principalId,
      requestId,
      ...body
    });
    return reply.code(res.statusCode).send(res.data);
  });

  app.post<{ Params: { id: string } }>('/v1/tasks/:id/runs', async (req, reply) => {
    const body = DispatchRunSchema.parse(req.body);
    const principalId = String(req.headers['x-principal-id'] ?? 'default');
    const requestId = req.headers['idempotency-key']
      ? String(req.headers['idempotency-key'])
      : undefined;

    const res = await runtime.dispatchNewRunForTask({
      principalId,
      requestId,
      taskId: req.params.id,
      ...body
    });
    return reply.code(res.statusCode).send(res.data);
  });

  app.post<{ Params: { id: string } }>('/v1/tasks/:id/fork', async (req, reply) => {
    const body = ForkTaskSchema.parse(req.body);
    const principalId = String(req.headers['x-principal-id'] ?? 'default');
    const requestId = req.headers['idempotency-key']
      ? String(req.headers['idempotency-key'])
      : undefined;

    const res = await runtime.forkTask({
      principalId,
      requestId,
      sourceTaskId: req.params.id,
      ...body
    });
    return reply.code(res.statusCode).send(res.data);
  });

  app.post<{ Params: { id: string } }>('/v1/tasks/:id/mailbox', async (req, reply) => {
    const body = MailboxEnqueueSchema.parse(req.body);
    const principalId = String(req.headers['x-principal-id'] ?? 'default');
    const requestId = req.headers['idempotency-key']
      ? String(req.headers['idempotency-key'])
      : undefined;

    const res = await runtime.sendMailboxMessage({
      principalId,
      requestId,
      taskId: req.params.id,
      ...body
    });
    return reply.code(res.statusCode).send(res.data);
  });

  app.post<{ Params: { id: string } }>('/v1/tasks/:id/cancel', async (req) => {
    const cancelledRunIds = await runtime.cancelTaskCascade(req.params.id);
    return { cancelledRunIds };
  });

  app.get<{ Params: { id: string } }>('/v1/runs/:id/diff', async (req) => {
    return runtime.getRunDiff(req.params.id);
  });

  app.post<{ Params: { id: string } }>('/v1/approvals/:id/decision', async (req, reply) => {
    const body = ApprovalDecisionSchema.parse(req.body);
    const principalId = String(req.headers['x-principal-id'] ?? 'default');
    const requestId = req.headers['idempotency-key']
      ? String(req.headers['idempotency-key'])
      : undefined;

    const res = await runtime.resolveApproval({
      principalId,
      requestId,
      approvalId: req.params.id,
      decision: body.decision
    });
    return reply.code(res.statusCode).send(res.data);
  });

  // v0.3 Intranet Governance: Agent Cards, Consultation & Caller Budgets
  app.get<{ Querystring: { team?: string; nodeId?: string; q?: string } }>('/v1/agents', async (req) => {
    return runtime.store.listAgentCards({
      team: req.query.team,
      nodeId: req.query.nodeId,
      query: req.query.q
    });
  });

  app.post('/v1/agents', async (req, reply) => {
    const body = RegisterAgentCardSchema.parse(req.body);
    const card = runtime.store.upsertAgentCard(body);
    return reply.code(201).send(card);
  });

  app.post<{ Params: { id: string } }>('/v1/agents/:id/consult', async (req, reply) => {
    const body = ConsultAgentSchema.parse(req.body);
    const principalId = String(req.headers['x-principal-id'] ?? 'default');
    const callerTeam = body.callerTeam ?? (req.headers['x-caller-team'] ? String(req.headers['x-caller-team']) : undefined);
    const requestId = req.headers['idempotency-key'] ? String(req.headers['idempotency-key']) : undefined;

    const res = await runtime.consultAgent({
      principalId,
      callerTeam,
      requestId,
      agentCardId: req.params.id,
      question: body.question,
      workflowId: body.workflowId,
      adapterConfig: body.adapterConfig
    });
    return reply.code(res.statusCode).send(res.data);
  });

  app.post('/v1/budgets', async (req, reply) => {
    const body = UpsertCallerBudgetSchema.parse(req.body);
    return reply.code(201).send(runtime.store.upsertCallerBudget(body));
  });

  app.get<{ Params: { principalId: string } }>('/v1/budgets/:principalId', async (req, reply) => {
    const budget = runtime.store.getCallerBudget(req.params.principalId);
    if (!budget) {
      return reply.code(404).send({ code: 'BUDGET_NOT_FOUND', message: 'Caller budget not configured' });
    }
    return budget;
  });

  // =========================================================================
  // v0.4 Remote Read-Only MCP Tools: Admin Target & Token Management + Audit
  // =========================================================================

  app.get<{ Querystring: { nodeId?: string } }>('/v1/remote-tools/targets', async (req) => {
    return runtime.store.listRemoteToolTargets({ nodeId: req.query.nodeId });
  });

  app.post('/v1/remote-tools/targets', async (req, reply) => {
    const body = UpsertRemoteToolTargetSchema.parse(req.body);
    const target = runtime.store.upsertRemoteToolTarget(body);
    return reply.code(201).send(target);
  });

  app.delete<{ Params: { id: string } }>('/v1/remote-tools/targets/:id', async (req, reply) => {
    const disabled = runtime.store.disableRemoteToolTarget(req.params.id);
    if (!disabled) {
      return reply.code(404).send({ code: 'TARGET_NOT_FOUND', message: 'Remote tool target not found' });
    }
    return { disabled: true, id: req.params.id };
  });

  app.post('/v1/remote-tools/tokens', async (req, reply) => {
    const body = IssueRemoteClientTokenSchema.parse(req.body);
    const issued = runtime.store.issueRemoteToolToken(body);
    return reply.code(201).send({
      id: issued.record.id,
      principalId: issued.record.principal_id,
      team: issued.record.team,
      expiresAt: issued.record.expires_at,
      token: issued.token
    });
  });

  app.post<{ Params: { id: string } }>('/v1/remote-tools/tokens/:id/revoke', async (req, reply) => {
    const revoked = runtime.store.revokeRemoteToolToken(req.params.id);
    if (!revoked) {
      return reply.code(404).send({ code: 'TOKEN_NOT_FOUND', message: 'Token not found or already revoked' });
    }
    return { revoked: true, id: req.params.id };
  });

  app.get<{ Querystring: { principalId?: string; targetId?: string; nodeId?: string; limit?: string } }>(
    '/v1/remote-tools/calls',
    async (req) => {
      return runtime.store.listRemoteToolCalls({
        principalId: req.query.principalId,
        targetId: req.query.targetId,
        nodeId: req.query.nodeId,
        limit: req.query.limit ? Number(req.query.limit) : 50
      });
    }
  );

  // Zero-Credential Streamable HTTP MCP Server (legacy /mcp)
  registerMcpRoutes(app, runtime);

  // v0.4 Isolated Remote Read-Only MCP Server (POST /mcp/remote)
  const remoteToolRouter =
    options.remoteToolRouter ??
    (options.remoteTransport
      ? new RemoteToolRouter(runtime.store, runtime.eventBus, options.remoteTransport)
      : undefined);
  if (remoteToolRouter) {
    registerRemoteMcpRoutes(app, remoteToolRouter, runtime.store);
  }

  app.get('/v1/ws', { websocket: true }, (socket) => {
    let unsubscribe: (() => void) | undefined;

    socket.on('message', (raw: Buffer | ArrayBuffer | Buffer[]) => {
      try {
        const text = Array.isArray(raw)
          ? Buffer.concat(raw).toString('utf8')
          : raw instanceof ArrayBuffer
            ? Buffer.from(raw).toString('utf8')
            : raw.toString('utf8');
        const parsed = WsSubscribeSchema.parse(JSON.parse(text));
        unsubscribe?.();
        const sub = runtime.eventBus.subscribe(
          {
            workflowId: parsed.workflowId,
            afterSeq: parsed.afterSeq
          },
          {
            send(event) {
              if (socket.readyState === socket.OPEN) {
                socket.send(JSON.stringify(event));
              }
            },
            close(code, reason) {
              if (socket.readyState === socket.OPEN) {
                socket.close(code, reason);
              }
            }
          }
        );
        unsubscribe = sub.unsubscribe;
      } catch (err) {
        socket.send(
          JSON.stringify({
            type: 'error',
            message: err instanceof Error ? err.message : 'Invalid subscribe frame'
          })
        );
      }
    });

    socket.on('close', () => {
      unsubscribe?.();
    });
  });

  return app;
}
