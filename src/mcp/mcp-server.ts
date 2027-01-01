import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { AppError } from '../protocol/types.js';
import type { CoordinatorRuntime } from '../runtime/coordinator.js';

interface JsonRpcRequest {
  jsonrpc: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const MCP_TOOLS: McpToolDefinition[] = [
  {
    name: 'coord_list_workflows',
    description: 'List active and recent coordination workflows (read-only).',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'number', default: 20 } }
    }
  },
  {
    name: 'coord_get_workflow_graph',
    description: 'Inspect full causal DAG snapshot (tasks, dependencies, runs, approvals, artifacts, leases) for a workflow.',
    inputSchema: {
      type: 'object',
      required: ['workflowId'],
      properties: { workflowId: { type: 'string' } }
    }
  },
  {
    name: 'coord_list_events',
    description: 'Read ordered causal events for a workflow after a given seq cursor.',
    inputSchema: {
      type: 'object',
      required: ['workflowId'],
      properties: {
        workflowId: { type: 'string' },
        afterSeq: { type: 'number', default: 0 },
        limit: { type: 'number', default: 100 }
      }
    }
  },
  {
    name: 'coord_list_artifacts',
    description: 'List immutable versioned artifacts on the shared workflow blackboard.',
    inputSchema: {
      type: 'object',
      required: ['workflowId'],
      properties: { workflowId: { type: 'string' } }
    }
  },
  {
    name: 'coord_publish_artifact',
    description: 'Publish an immutable versioned artifact to the shared blackboard guarded by Fencing Token.',
    inputSchema: {
      type: 'object',
      required: ['workflowId', 'taskId', 'runId', 'fencingToken', 'name', 'uri'],
      properties: {
        workflowId: { type: 'string' },
        taskId: { type: 'string' },
        runId: { type: 'string' },
        fencingToken: { type: 'number' },
        name: { type: 'string' },
        uri: { type: 'string' },
        sha256: { type: 'string' },
        content: { type: 'string' }
      }
    }
  },
  {
    name: 'coord_list_leases',
    description: 'List active soft resource leases across workspace paths.',
    inputSchema: {
      type: 'object',
      properties: { workflowId: { type: 'string' } }
    }
  },
  {
    name: 'coord_acquire_lease',
    description: 'Acquire or refresh a READ/WRITE soft lease on a workspace file or directory path.',
    inputSchema: {
      type: 'object',
      required: ['resourceKey', 'taskId', 'runId', 'fencingToken', 'mode'],
      properties: {
        resourceKey: { type: 'string' },
        taskId: { type: 'string' },
        runId: { type: 'string' },
        fencingToken: { type: 'number' },
        mode: { type: 'string', enum: ['READ', 'WRITE'] },
        ttlMs: { type: 'number', default: 60000 }
      }
    }
  },
  {
    name: 'coord_send_mailbox',
    description: 'Enqueue a controlled followUp or steer message to a task mailbox (abort is blocked over zero-credential MCP).',
    inputSchema: {
      type: 'object',
      required: ['taskId', 'kind', 'payload'],
      properties: {
        taskId: { type: 'string' },
        kind: { type: 'string', enum: ['followUp', 'steer'] },
        payload: { type: 'object' },
        coalesceKey: { type: 'string' }
      }
    }
  },
  {
    name: 'coord_list_agent_cards',
    description: 'Discover registered intranet domain/service Agent Cards by team or keyword.',
    inputSchema: {
      type: 'object',
      properties: {
        team: { type: 'string' },
        query: { type: 'string' }
      }
    }
  },
  {
    name: 'coord_ask_agent',
    description: 'Consult another team or domain Agent Card with automatic RBAC, caller budget, and read-only sandbox enforcement.',
    inputSchema: {
      type: 'object',
      required: ['agentCardId', 'question'],
      properties: {
        agentCardId: { type: 'string' },
        question: { type: 'string' },
        callerPrincipalId: { type: 'string', default: 'mcp-caller' },
        callerTeam: { type: 'string' },
        workflowId: { type: 'string' }
      }
    }
  }
];

function okJsonRpc(id: string | number | null | undefined, result: unknown) {
  return {
    jsonrpc: '2.0',
    id: id ?? null,
    result
  };
}

function errJsonRpc(id: string | number | null | undefined, code: number, message: string) {
  return {
    jsonrpc: '2.0',
    id: id ?? null,
    error: { code, message }
  };
}

function textResult(data: unknown, isError = false) {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    isError
  };
}

/**
 * Registers a Zero-Credential Streamable HTTP MCP Server on `POST /mcp`.
 * Exposes read-only inspection and controlled coordination primitives without
 * leaking environment credentials, arbitrary shell execution, or privileged operator actions.
 */
export function registerMcpRoutes(app: FastifyInstance, runtime: CoordinatorRuntime): void {
  app.post('/mcp', async (req, reply) => {
    const body = req.body as JsonRpcRequest | undefined;
    if (!body || body.jsonrpc !== '2.0' || typeof body.method !== 'string') {
      return reply.code(400).send(errJsonRpc(null, -32600, 'Invalid JSON-RPC 2.0 request'));
    }

    const { id, method, params = {} } = body;

    if (method === 'initialize') {
      return reply.send(
        okJsonRpc(id, {
          protocolVersion: '2025-03-26',
          capabilities: { tools: { listChanged: false } },
          serverInfo: {
            name: 'agent-coordination-infra-mcp',
            version: '0.1.0'
          }
        })
      );
    }

    if (method === 'notifications/initialized') {
      return reply.code(202).send();
    }

    if (method === 'ping') {
      return reply.send(okJsonRpc(id, {}));
    }

    if (method === 'tools/list') {
      return reply.send(okJsonRpc(id, { tools: MCP_TOOLS }));
    }

    if (method === 'tools/call') {
      const toolName = String(params.name ?? '');
      const args = (params.arguments as Record<string, unknown> | undefined) ?? {};

      try {
        const result = await dispatchMcpTool(runtime, toolName, args);
        return reply.send(okJsonRpc(id, textResult(result, false)));
      } catch (err: unknown) {
        if (err instanceof AppError) {
          return reply.send(
            okJsonRpc(id, textResult({ code: err.code, message: err.message }, true))
          );
        }
        return reply.send(
          okJsonRpc(
            id,
            textResult(
              { code: 'MCP_TOOL_ERROR', message: err instanceof Error ? err.message : String(err) },
              true
            )
          )
        );
      }
    }

    return reply.send(errJsonRpc(id, -32601, `Method not found: ${method}`));
  });
}

async function dispatchMcpTool(
  runtime: CoordinatorRuntime,
  name: string,
  args: Record<string, unknown>
): Promise<unknown> {
  switch (name) {

    case 'coord_list_agent_cards':
      return runtime.store.listAgentCards({
        team: typeof args.team === 'string' ? args.team : undefined,
        query: typeof args.query === 'string' ? args.query : undefined
      });

    case 'coord_ask_agent': {
      const res = await runtime.consultAgent({
        principalId: typeof args.callerPrincipalId === 'string' ? args.callerPrincipalId : 'mcp-caller',
        callerTeam: typeof args.callerTeam === 'string' ? args.callerTeam : undefined,
        agentCardId: String(args.agentCardId ?? ''),
        question: String(args.question ?? ''),
        workflowId: typeof args.workflowId === 'string' ? args.workflowId : undefined
      });
      return res.data;
    }

    case 'coord_list_workflows':
      return runtime.store.listWorkflows(Number(args.limit ?? 20));

    case 'coord_get_workflow_graph': {
      const graph = runtime.store.getWorkflowGraph(String(args.workflowId ?? ''));
      if (!graph) {
        throw new AppError(404, 'WORKFLOW_NOT_FOUND', `Workflow "${args.workflowId}" not found`);
      }
      return graph;
    }

    case 'coord_list_events':
      return runtime.store.listEventsAfter(
        String(args.workflowId ?? ''),
        Number(args.afterSeq ?? 0),
        Math.min(500, Number(args.limit ?? 100))
      );

    case 'coord_list_artifacts':
      return runtime.store.listArtifacts(String(args.workflowId ?? ''));

    case 'coord_publish_artifact': {
      const sha256 =
        typeof args.sha256 === 'string' && args.sha256.length > 0
          ? args.sha256
          : crypto
              .createHash('sha256')
              .update(String(args.content ?? args.uri ?? ''))
              .digest('hex');
      const res = runtime.publishArtifact({
        principalId: 'mcp-zero-cred',
        workflowId: String(args.workflowId),
        taskId: String(args.taskId),
        runId: String(args.runId),
        fencingToken: Number(args.fencingToken),
        name: String(args.name),
        uri: String(args.uri),
        sha256
      });
      return res.data;
    }

    case 'coord_list_leases':
      return runtime.store.listActiveResourceLeases(
        typeof args.workflowId === 'string' ? args.workflowId : undefined
      );

    case 'coord_acquire_lease': {
      const mode = args.mode === 'WRITE' ? 'WRITE' : 'READ';
      const res = runtime.acquireResourceLease({
        principalId: 'mcp-zero-cred',
        resourceKey: String(args.resourceKey),
        taskId: String(args.taskId),
        runId: String(args.runId),
        fencingToken: Number(args.fencingToken),
        mode,
        ttlMs: Number(args.ttlMs ?? 60_000)
      });
      return res.data;
    }

    case 'coord_send_mailbox': {
      const kind = String(args.kind ?? '');
      if (kind !== 'followUp' && kind !== 'steer') {
        throw new AppError(
          403,
          'MCP_FORBIDDEN_KIND',
          'Zero-credential MCP only allows followUp and steer mailbox messages'
        );
      }
      const res = await runtime.sendMailboxMessage({
        principalId: 'mcp-zero-cred',
        taskId: String(args.taskId),
        kind,
        payload: (args.payload as Record<string, unknown>) ?? {},
        coalesceKey: typeof args.coalesceKey === 'string' ? args.coalesceKey : undefined
      });
      return res.data;
    }

    default:
      throw new AppError(404, 'MCP_TOOL_NOT_FOUND', `Unknown MCP tool: ${name}`);
  }
}
