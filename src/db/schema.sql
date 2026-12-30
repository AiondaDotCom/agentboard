CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  -- SHA-256 of the API key; the key itself is shown once and never stored.
  api_key_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  -- Removed agents stay as authors of their work but cannot sign in.
  deactivated_at TEXT
);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  columns TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  -- Deleted projects are hidden, not removed. deletion_id names this deletion.
  deleted_at TEXT,
  deleted_by TEXT,
  deletion_id TEXT
);

CREATE TABLE IF NOT EXISTS tickets (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  column_name TEXT NOT NULL DEFAULT 'backlog',
  position INTEGER NOT NULL DEFAULT 0,
  group_name TEXT,
  blocked_reason TEXT,
  priority TEXT NOT NULL DEFAULT 'medium',
  work_type TEXT,
  agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  assignee_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  deleted_at TEXT,
  deleted_by TEXT,
  deletion_id TEXT,
  -- The assignee was deactivated while the project was hidden.
  assignment_void INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS ticket_dependencies (
  ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  depends_on_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  PRIMARY KEY (ticket_id, depends_on_id)
);

CREATE INDEX IF NOT EXISTS idx_deps_depends_on ON ticket_dependencies(depends_on_id);

CREATE TABLE IF NOT EXISTS comments (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS activity_log (
  id TEXT PRIMARY KEY,
  agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  ticket_id TEXT,
  project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
  action TEXT NOT NULL,
  details TEXT NOT NULL DEFAULT '',
  timestamp TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY,
  agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  status_code INTEGER NOT NULL DEFAULT 200,
  request_body TEXT NOT NULL DEFAULT '',
  timestamp TEXT NOT NULL DEFAULT (datetime('now')),
  -- Set where the entry belongs to exactly one ticket.
  ticket_id TEXT
);

CREATE TABLE IF NOT EXISTS ticket_revisions (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  field TEXT NOT NULL,
  old_value TEXT NOT NULL DEFAULT '',
  new_value TEXT NOT NULL DEFAULT '',
  timestamp TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_revisions_ticket ON ticket_revisions(ticket_id);

CREATE INDEX IF NOT EXISTS idx_tickets_project ON tickets(project_id);
CREATE INDEX IF NOT EXISTS idx_tickets_group ON tickets(project_id, group_name);
CREATE INDEX IF NOT EXISTS idx_tickets_column ON tickets(column_name);
CREATE INDEX IF NOT EXISTS idx_comments_ticket ON comments(ticket_id);
CREATE INDEX IF NOT EXISTS idx_activity_ticket ON activity_log(ticket_id);
CREATE INDEX IF NOT EXISTS idx_audit_timestamp ON audit_log(timestamp);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS mcp_sessions (
  session_id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_used_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS runtime_reports (
  host TEXT PRIMARY KEY,
  working_codex INTEGER NOT NULL DEFAULT 0,
  working_claude INTEGER NOT NULL DEFAULT 0,
  working_opencode INTEGER NOT NULL DEFAULT 0,
  working_cursor INTEGER NOT NULL DEFAULT 0,
  idle_codex INTEGER NOT NULL DEFAULT 0,
  idle_claude INTEGER NOT NULL DEFAULT 0,
  idle_opencode INTEGER NOT NULL DEFAULT 0,
  idle_cursor INTEGER NOT NULL DEFAULT 0,
  reported_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_runtime_reports_reported_at ON runtime_reports(reported_at);

-- No foreign keys: event history must survive deletion of its subject.
CREATE TABLE IF NOT EXISTS board_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  payload TEXT NOT NULL,
  timestamp TEXT NOT NULL
);

-- Immutable HTML source versions; review and human approval are version-specific.
CREATE TABLE IF NOT EXISTS html_draft_versions (
  draft_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  data TEXT NOT NULL,
  PRIMARY KEY (draft_id, version)
);
CREATE INDEX IF NOT EXISTS idx_html_drafts_ticket ON html_draft_versions(ticket_id);
-- Immutable simplified-BPMN versions of the business process a ticket describes.
CREATE TABLE IF NOT EXISTS process_diagram_versions (
  diagram_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  data TEXT NOT NULL,
  PRIMARY KEY (diagram_id, version)
);
CREATE INDEX IF NOT EXISTS idx_process_diagrams_ticket ON process_diagram_versions(ticket_id);
CREATE TABLE IF NOT EXISTS html_draft_screenshots (
  id TEXT PRIMARY KEY,
  draft_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  data TEXT NOT NULL,
  png BLOB NOT NULL,
  FOREIGN KEY (draft_id, version) REFERENCES html_draft_versions(draft_id, version) ON DELETE CASCADE
);

-- Ids of permanently deleted tickets and projects. Nothing else is kept.
CREATE TABLE IF NOT EXISTS purged_objects (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  deletion_id TEXT NOT NULL,
  purged_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- End-to-end encrypted projects, format 2. The server knows who wrote an entry and
-- which blocks belong to it, never what is inside. Every column has to be in the
-- list of tests/unit/e2e/visible.test.ts. The tables of format 1 (e2e_projects and
-- others) can still be in old databases. Nothing reads or deletes them.
CREATE TABLE IF NOT EXISTS sealed_projects (
  id TEXT PRIMARY KEY,
  format INTEGER NOT NULL,
  -- Signed by the owner. Has the same form in every format.
  card TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sealed_entries (
  project_id TEXT NOT NULL REFERENCES sealed_projects(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  operation_id TEXT NOT NULL,
  entry TEXT NOT NULL,
  PRIMARY KEY (project_id, seq),
  UNIQUE (project_id, operation_id)
);

-- One row for each block an entry names. Nobody can ask for a single one.
CREATE TABLE IF NOT EXISTS sealed_blocks (
  project_id TEXT NOT NULL,
  id TEXT NOT NULL,
  hash TEXT NOT NULL,
  -- Key id of whoever wrote it, for the share of each agent.
  author TEXT NOT NULL,
  -- Its place in the history that counts. NULL if only another history has it.
  seq INTEGER,
  position INTEGER,
  -- NULL if it is missing or was removed for good. Which of both, the entries say.
  data BLOB,
  PRIMARY KEY (project_id, id, hash)
);
CREATE INDEX IF NOT EXISTS idx_sealed_blocks_place ON sealed_blocks(project_id, seq);
CREATE INDEX IF NOT EXISTS idx_sealed_blocks_id ON sealed_blocks(project_id, id, seq) WHERE seq IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_sealed_blocks_author ON sealed_blocks(project_id, author) WHERE data IS NOT NULL AND seq IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_sealed_blocks_empty ON sealed_blocks(project_id, id) WHERE data IS NULL;

-- Blocks the owner has removed for good, whichever history counts. '*' stands for
-- all of a project. Nothing of it is stored again. Orders of an earlier key of the
-- owner (its key id) count only while a project still names them, because somebody
-- else could have given them.
CREATE TABLE IF NOT EXISTS sealed_removed (
  project_id TEXT NOT NULL,
  id TEXT NOT NULL,
  owner TEXT NOT NULL,
  PRIMARY KEY (project_id, id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS sealed_keys (
  project_id TEXT NOT NULL REFERENCES sealed_projects(id) ON DELETE CASCADE,
  epoch INTEGER NOT NULL,
  recipient TEXT NOT NULL,
  wrapped TEXT NOT NULL,
  PRIMARY KEY (project_id, epoch, recipient)
);

-- Setup of an agent with a pairing code. The code itself never gets here.
CREATE TABLE IF NOT EXISTS e2e_pairings (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  request TEXT,
  owner_nonce TEXT,
  agent_nonce TEXT,
  approval TEXT,
  rejected INTEGER NOT NULL DEFAULT 0,
  -- Signed time of the last claim that was accepted.
  claimed_at INTEGER NOT NULL DEFAULT 0
);

-- Agents with agentboard-client. Their API key only counts together with a
-- signature of these keys and an access value that changes with every sign-in.
CREATE TABLE IF NOT EXISTS agent_devices (
  agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
  keys TEXT NOT NULL,
  current_hash TEXT,
  previous_hash TEXT,
  version INTEGER NOT NULL DEFAULT 0,
  session_id TEXT,
  used INTEGER NOT NULL DEFAULT 0,
  blocked_at TEXT
);

-- Operations of agents that were executed, so that a repetition after a lost
-- answer adds nothing twice. Without content, and removed after seven days.
CREATE TABLE IF NOT EXISTS operations (
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  time INTEGER NOT NULL,
  op TEXT NOT NULL,
  object_id TEXT,
  version INTEGER,
  -- Where the change was made, and a hash of the whole request
  project_id TEXT NOT NULL,
  ticket_id TEXT,
  request TEXT NOT NULL,
  PRIMARY KEY (agent_id, id)
);
CREATE INDEX IF NOT EXISTS idx_operations_time ON operations(time);

-- After a backup was restored: encrypted projects whose owner has not said yet
-- which history goes on. They accept nothing but what was lost.
CREATE TABLE IF NOT EXISTS sealed_restores (
  project_id TEXT PRIMARY KEY REFERENCES sealed_projects(id) ON DELETE CASCADE,
  -- Hash of an entry after which nothing is added: the owner went back to it, or several could follow
  stop_at TEXT,
  -- Hash of a closing entry for this data that came back before all it needs
  closing TEXT,
  -- It is over, by a closing entry that came back. What followed that may still come, until somebody writes
  closed INTEGER NOT NULL DEFAULT 0
);

-- Signed entries of other histories. Never deleted, only their blocks. Except what
-- an agent has sent and nobody could check until the restore was closed.
CREATE TABLE IF NOT EXISTS sealed_aside (
  project_id TEXT NOT NULL,
  hash TEXT NOT NULL,
  seq INTEGER NOT NULL,
  -- Hash of the entry before it, and how many blocks it names. Both are in the entry
  prev TEXT NOT NULL,
  blocks INTEGER NOT NULL,
  entry TEXT NOT NULL,
  -- Who has delivered it, if it was an agent, and whether nobody could check it
  agent_id TEXT,
  unchecked INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (project_id, hash)
);
CREATE INDEX IF NOT EXISTS idx_sealed_aside_prev ON sealed_aside(project_id, prev);
CREATE INDEX IF NOT EXISTS idx_sealed_aside_agent ON sealed_aside(project_id, agent_id);
CREATE TABLE IF NOT EXISTS sealed_aside_keys (
  project_id TEXT NOT NULL,
  hash TEXT NOT NULL,
  wrapped TEXT NOT NULL,
  PRIMARY KEY (project_id, hash)
);

-- Agents that may compare and deliver entries of a project, but read no content.
CREATE TABLE IF NOT EXISTS e2e_checks (
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL,
  PRIMARY KEY (agent_id, project_id)
);

-- Agents the restore has deactivated. They keep their tickets.
CREATE TABLE IF NOT EXISTS suspended_agents (
  agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE
);
