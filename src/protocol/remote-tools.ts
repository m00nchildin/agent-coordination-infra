import { z } from 'zod';

export const REMOTE_TOOL_PROTOCOL_VERSION = 'remoteToolsV1' as const;

export const REMOTE_TOOL_OPS = [
  'list_files',
  'search',
  'read_file',
  'find_symbol'
] as const;

export type RemoteToolOp = (typeof REMOTE_TOOL_OPS)[number];

export const REMOTE_TOOL_LIMITS = {
  MAX_LIST_ENTRIES: 100,
  MAX_SEARCH_MATCHES: 20,
  MAX_READ_LINES: 120,
  MAX_SCAN_FILES: 1000,
  MAX_SCAN_BYTES: 16 * 1024 * 1024, // 16 MiB
  MAX_FILE_BYTES: 1 * 1024 * 1024, // 1 MiB
  MAX_RESULT_BYTES: 16 * 1024, // 16 KiB UTF-8 serialized
  MAX_LINE_BYTES: 4096,
  MAX_WS_FRAME_BYTES: 64 * 1024, // 64 KiB
  MAX_MCP_BODY_BYTES: 32 * 1024, // 32 KiB
  DEFAULT_TIMEOUT_MS: 10_000,
  DEFAULT_PER_MINUTE_LIMIT: 30,
  DEFAULT_DAILY_BYTES_LIMIT: 10 * 1024 * 1024, // 10 MiB
  DEFAULT_MAX_NODE_CONCURRENCY: 4,
  DEFAULT_MAX_PRINCIPAL_CONCURRENCY: 2,
  DEDUP_WINDOW_MS: 5 * 60 * 1000 // 5 minutes
} as const;

export type RemoteToolCallStatus =
  | 'RECEIVED'
  | 'AUTHORIZED'
  | 'DISPATCHED'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'TIMED_OUT'
  | 'CANCELLED'
  | 'DENIED'
  | 'INTERRUPTED';

export type RemoteToolErrorCode =
  | 'ACCESS_DENIED'
  | 'PATH_UNAVAILABLE'
  | 'STALE_FILE'
  | 'LINE_TOO_LONG'
  | 'UNSUPPORTED_LANGUAGE'
  | 'NODE_OFFLINE'
  | 'REQUEST_CONFLICT'
  | 'RATE_LIMITED'
  | 'QUOTA_EXCEEDED'
  | 'CONCURRENCY_LIMIT'
  | 'TOOL_TIMEOUT'
  | 'TOOL_CANCELLED'
  | 'HIGH_RISK_SECRET_BLOCKED'
  | 'INVALID_ARGS'
  | 'TOOL_UNSUPPORTED'
  | 'RESPONSE_TOO_LARGE'
  | 'INTERRUPTED'
  | 'INTERNAL_ERROR';

// ============================================================================
// Strict MCP Tool Argument Schemas (reject any extra fields)
// ============================================================================

export const RemoteCatalogArgsSchema = z
  .object({
    query: z.string().max(200).optional()
  })
  .strict();

export const RemoteListFilesArgsSchema = z
  .object({
    targetId: z.string().min(1).max(128),
    path: z.string().max(512).default(''),
    clientRequestId: z.string().min(1).max(128).optional(),
    workflowId: z.string().min(1).max(128).optional()
  })
  .strict();

export const RemoteSearchArgsSchema = z
  .object({
    targetId: z.string().min(1).max(128),
    query: z.string().min(1).max(200),
    path: z.string().max(512).default(''),
    clientRequestId: z.string().min(1).max(128).optional(),
    workflowId: z.string().min(1).max(128).optional()
  })
  .strict();

export const RemoteReadFileArgsSchema = z
  .object({
    targetId: z.string().min(1).max(128),
    path: z.string().min(1).max(512),
    startLine: z.number().int().min(1),
    endLine: z.number().int().min(1),
    expectedVersion: z.string().min(1).max(128).optional(),
    clientRequestId: z.string().min(1).max(128).optional(),
    workflowId: z.string().min(1).max(128).optional()
  })
  .strict()
  .refine((v) => v.endLine >= v.startLine, {
    message: 'endLine must be greater than or equal to startLine'
  })
  .refine((v) => v.endLine - v.startLine + 1 <= REMOTE_TOOL_LIMITS.MAX_READ_LINES, {
    message: `Cannot read more than ${REMOTE_TOOL_LIMITS.MAX_READ_LINES} lines per call`
  });

export const RemoteFindSymbolArgsSchema = z
  .object({
    targetId: z.string().min(1).max(128),
    symbol: z.string().min(1).max(200),
    path: z.string().max(512).default(''),
    clientRequestId: z.string().min(1).max(128).optional(),
    workflowId: z.string().min(1).max(128).optional()
  })
  .strict();

// ============================================================================
// Admin Configuration Schemas
// ============================================================================

export const UpsertRemoteToolTargetSchema = z
  .object({
    id: z.string().min(1).max(128),
    nodeId: z.string().min(1).max(128),
    repoId: z.string().min(1).max(128),
    ownerUid: z.string().min(1).max(128),
    description: z.string().min(1).max(500),
    allowedPrincipals: z.array(z.string().min(1)).default([]),
    allowedTeams: z.array(z.string().min(1)).default([]),
    allowedOps: z.array(z.enum(REMOTE_TOOL_OPS)).default([...REMOTE_TOOL_OPS]),
    allowExternalModel: z.boolean().default(false),
    enabled: z.boolean().default(false),
    expiresAt: z.number().int().positive().nullable().optional(),
    maxBytesPerCall: z
      .number()
      .int()
      .min(256)
      .max(REMOTE_TOOL_LIMITS.MAX_RESULT_BYTES)
      .default(REMOTE_TOOL_LIMITS.MAX_RESULT_BYTES)
  })
  .strict();

export const IssueRemoteClientTokenSchema = z
  .object({
    principalId: z.string().min(1).max(128),
    team: z.string().min(1).max(128).default('default'),
    ttlMs: z.number().int().min(60_000).max(90 * 24 * 60 * 60 * 1000).default(7 * 24 * 60 * 60 * 1000)
  })
  .strict();

// ============================================================================
// Wire Protocol Types (Worker B <-> Control Plane)
// ============================================================================

export interface RemoteToolsCapability {
  protocolVersion: typeof REMOTE_TOOL_PROTOCOL_VERSION;
  repoIds: string[];
  ops: RemoteToolOp[];
  maxToolConcurrency: number;
}

export interface ToolInvokeFrame {
  type: 'tool.invoke';
  requestId: string;
  connectionId: string;
  repoId: string;
  op: RemoteToolOp;
  args: Record<string, unknown>;
  timeoutMs: number;
  maxBytes: number;
  policyVersion: number;
}

export interface ToolResultFrame {
  type: 'tool.result';
  requestId: string;
  connectionId: string;
  ok: boolean;
  data?: Record<string, unknown>;
  errorCode?: RemoteToolErrorCode;
  errorMessage?: string;
  scannedBytes: number;
  elapsedMs: number;
}

export interface ToolCancelFrame {
  type: 'tool.cancel';
  requestId: string;
  connectionId: string;
  reason: string;
}

// ============================================================================
// SQLite Record Types
// ============================================================================

export interface RemoteToolTargetRecord {
  id: string;
  node_id: string;
  repo_id: string;
  owner_uid: string;
  description: string;
  allowed_principals_json: string;
  allowed_teams_json: string;
  allowed_ops_json: string;
  allow_external_model: number;
  enabled: number;
  expires_at: number | null;
  policy_version: number;
  max_bytes_per_call: number;
  updated_at: number;
}

export interface RemoteToolTokenRecord {
  id: string;
  token_hash: string;
  principal_id: string;
  team: string;
  expires_at: number;
  revoked_at: number | null;
  created_at: number;
}

export interface RemoteToolCallRecord {
  request_id: string;
  principal_id: string;
  team: string;
  client_request_id: string | null;
  args_hmac: string | null;
  target_id: string;
  node_id: string | null;
  repo_id: string | null;
  op: string;
  workflow_id: string | null;
  policy_version: number;
  status: RemoteToolCallStatus;
  elapsed_ms: number;
  scanned_bytes: number;
  returned_bytes: number;
  reserved_bytes: number;
  error_code: string | null;
  settled: number;
  usage_date: string;
  created_at: number;
  finished_at: number | null;
}

export interface RemoteToolUsageRecord {
  principal_id: string;
  window_key: string;
  request_count: number;
  used_bytes: number;
  reserved_bytes: number;
  updated_at: number;
}

// ============================================================================
// Tool Result Data Shapes
// ============================================================================

export interface ListFilesEntry {
  path: string;
  kind: 'file' | 'dir';
  size?: number;
}

export interface ListFilesResult {
  path: string;
  entries: ListFilesEntry[];
  truncated: boolean;
}

export interface SearchMatchItem {
  path: string;
  line: number;
  excerpt: string;
  version: string;
  redacted: boolean;
}

export interface SearchResult {
  matches: SearchMatchItem[];
  truncated: boolean;
}

export interface ReadFileResult {
  path: string;
  startLine: number;
  endLine: number;
  text: string;
  version: string;
  redacted: boolean;
  truncated: boolean;
  nextLine: number | null;
}

export interface SymbolLocationItem {
  path: string;
  line: number;
  column: number;
  kind: string;
  name: string;
  version: string;
}

export interface FindSymbolResult {
  matches: SymbolLocationItem[];
  truncated: boolean;
}

export interface RemoteCatalogItem {
  targetId: string;
  description: string;
  ownerUid: string;
  allowedOps: RemoteToolOp[];
  policyVersion: number;
  limits: {
    maxBytesPerCall: number;
    maxListEntries: number;
    maxSearchMatches: number;
    maxReadLines: number;
  };
}
