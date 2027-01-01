export const SCHEMA_SQL = `PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS nodes (
  id                TEXT PRIMARY KEY,
  kind              TEXT NOT NULL CHECK (kind IN ('local', 'remote')),
  labels_json       TEXT NOT NULL DEFAULT '{}',
  status            TEXT NOT NULL CHECK (status IN ('ONLINE', 'DRAINING', 'OFFLINE')),
  max_slots         INTEGER NOT NULL DEFAULT 4,
  active_slots      INTEGER NOT NULL DEFAULT 0,
  last_heartbeat_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS workflows (
  id                TEXT PRIMARY KEY,
  goal              TEXT NOT NULL,
  state             TEXT NOT NULL CHECK (state IN ('RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'HALTED')),
  max_depth         INTEGER NOT NULL DEFAULT 3,
  max_tokens        INTEGER NOT NULL DEFAULT 500000,
  used_tokens       INTEGER NOT NULL DEFAULT 0,
  deadline_at       INTEGER NOT NULL,
  next_seq          INTEGER NOT NULL DEFAULT 0,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id                TEXT PRIMARY KEY,
  workflow_id       TEXT NOT NULL REFERENCES workflows(id),
  parent_task_id    TEXT REFERENCES tasks(id),
  depth             INTEGER NOT NULL DEFAULT 0,
  agent_type        TEXT NOT NULL,
  selector_json     TEXT NOT NULL DEFAULT '{}',
  state             TEXT NOT NULL CHECK (state IN (
                      'PENDING', 'READY', 'RUNNING', 'WAITING_APPROVAL',
                      'SUCCEEDED', 'FAILED', 'CANCELLED', 'INTERRUPTED', 'CIRCUIT_OPEN'
                    )),
  fencing_token     INTEGER NOT NULL DEFAULT 0,
  max_tokens        INTEGER NOT NULL,
  used_tokens       INTEGER NOT NULL DEFAULT 0,
  consecutive_errs  INTEGER NOT NULL DEFAULT 0,
  last_err_sig      TEXT,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS task_dependencies (
  task_id            TEXT NOT NULL REFERENCES tasks(id),
  depends_on_task_id TEXT NOT NULL REFERENCES tasks(id),
  PRIMARY KEY (task_id, depends_on_task_id)
);

CREATE TABLE IF NOT EXISTS runs (
  id                  TEXT PRIMARY KEY,
  task_id             TEXT NOT NULL REFERENCES tasks(id),
  node_id             TEXT NOT NULL REFERENCES nodes(id),
  fencing_token       INTEGER NOT NULL,
  provider_session_id TEXT,
  pgid                INTEGER,
  worktree_path       TEXT,
  base_commit         TEXT,
  state               TEXT NOT NULL CHECK (state IN (
                        'QUEUED', 'RUNNING', 'WAITING_APPROVAL',
                        'SUCCEEDED', 'FAILED', 'CANCELLED', 'INTERRUPTED'
                      )),
  error_code          TEXT,
  started_at          INTEGER NOT NULL,
  finished_at         INTEGER
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_single_active
  ON runs(task_id)
  WHERE state IN ('QUEUED', 'RUNNING', 'WAITING_APPROVAL');

CREATE TABLE IF NOT EXISTS mailbox_messages (
  id               TEXT PRIMARY KEY,
  task_id          TEXT NOT NULL REFERENCES tasks(id),
  kind             TEXT NOT NULL CHECK (kind IN ('followUp', 'steer', 'abort')),
  payload_json     TEXT NOT NULL,
  coalesce_key     TEXT,
  state            TEXT NOT NULL CHECK (state IN ('PENDING', 'LEASED', 'ACKED', 'DEAD')),
  lease_owner      TEXT,
  lease_expires_at INTEGER,
  attempt          INTEGER NOT NULL DEFAULT 0,
  max_attempts     INTEGER NOT NULL DEFAULT 3,
  created_at       INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mailbox_poll
  ON mailbox_messages(task_id, state, lease_expires_at);

CREATE TABLE IF NOT EXISTS events (
  workflow_id  TEXT NOT NULL REFERENCES workflows(id),
  seq          INTEGER NOT NULL,
  task_id      TEXT,
  run_id       TEXT,
  causation_id TEXT,
  type         TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  PRIMARY KEY (workflow_id, seq)
);

CREATE TABLE IF NOT EXISTS artifacts (
  id            TEXT PRIMARY KEY,
  workflow_id   TEXT NOT NULL REFERENCES workflows(id),
  task_id       TEXT NOT NULL REFERENCES tasks(id),
  run_id        TEXT NOT NULL REFERENCES runs(id),
  fencing_token INTEGER NOT NULL,
  name          TEXT NOT NULL,
  version       INTEGER NOT NULL,
  uri           TEXT NOT NULL,
  sha256        TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  UNIQUE (workflow_id, name, version)
);

CREATE TABLE IF NOT EXISTS resource_leases (
  resource_key  TEXT PRIMARY KEY,
  task_id       TEXT NOT NULL REFERENCES tasks(id),
  run_id        TEXT NOT NULL REFERENCES runs(id),
  fencing_token INTEGER NOT NULL,
  mode          TEXT NOT NULL CHECK (mode IN ('READ', 'WRITE')),
  expires_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS approvals (
  id             TEXT PRIMARY KEY,
  task_id        TEXT NOT NULL REFERENCES tasks(id),
  run_id         TEXT NOT NULL REFERENCES runs(id),
  action_summary TEXT NOT NULL,
  state          TEXT NOT NULL CHECK (state IN ('PENDING', 'APPROVED', 'DENIED', 'EXPIRED')),
  expires_at     INTEGER NOT NULL,
  decided_at     INTEGER
);

CREATE TABLE IF NOT EXISTS request_dedup (
  principal_id  TEXT NOT NULL,
  request_id    TEXT NOT NULL,
  request_hash  TEXT NOT NULL,
  status_code   INTEGER NOT NULL,
  response_json TEXT NOT NULL,
  expires_at    INTEGER NOT NULL,
  PRIMARY KEY (principal_id, request_id)
);


-- v0.3 Intranet Governance: Agent Cards & Caller Budgets
CREATE TABLE IF NOT EXISTS agent_cards (
  id              TEXT PRIMARY KEY,
  node_id         TEXT NOT NULL,
  owner_uid       TEXT NOT NULL,
  team            TEXT NOT NULL,
  agent_type      TEXT NOT NULL,
  display_name    TEXT NOT NULL,
  description     TEXT NOT NULL,
  repos_json      TEXT NOT NULL DEFAULT '[]',
  visibility      TEXT NOT NULL DEFAULT 'TEAM',
  read_only       INTEGER NOT NULL DEFAULT 1,
  max_concurrency INTEGER NOT NULL DEFAULT 4,
  updated_at      INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_agent_cards_team ON agent_cards(team);

CREATE TABLE IF NOT EXISTS caller_budgets (
  principal_id      TEXT PRIMARY KEY,
  team              TEXT NOT NULL DEFAULT 'default',
  daily_token_limit INTEGER NOT NULL,
  used_tokens       INTEGER NOT NULL DEFAULT 0,
  window_date       TEXT NOT NULL,
  updated_at        INTEGER NOT NULL
);
`;
