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
