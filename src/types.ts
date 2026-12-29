// ---------------------------------------------------------------------------
// Agentboard – shared type definitions
// ---------------------------------------------------------------------------

/**
 * Kanban column id a ticket can live in. Columns are configured per project
 * (see Project.columns), so this is an open string – validation happens in
 * the service layer against the owning project's column set.
 */
export type Column = string;

/** Runtime activity reported by a lightweight collector on an agent host. */
export interface RuntimeReport {
  host: string;
  workingCodex: number;
  workingClaude: number;
  workingOpenCode: number;
  workingCursor: number;
  idleCodex: number;
  idleClaude: number;
  idleOpenCode: number;
  idleCursor: number;
  reportedAt: string;
}

export interface RuntimeStatus {
  working: number;
  idle: number;
  codexWorking: number;
  claudeWorking: number;
  openCodeWorking: number;
  cursorWorking: number;
  workingSince: string | null;
  workingForSeconds: number;
  hosts: RuntimeReport[];
}

/** A single board column as configured on a project. */
export interface ColumnDef {
  /** Stable slug used in ticket.column (e.g. 'in_progress'). */
  id: string;
  /** Display name shown in the UI (e.g. 'In Progress'). */
  title: string;
  /** What an AI agent should do with tickets in this column. Absent when unset. */
  instruction?: string;
}

/** Upper bound for a column instruction. */
export const MAX_COLUMN_INSTRUCTION = 2000;

/**
 * Default column set for new projects.
 * Convention: the FIRST column is where new tickets land; the LAST column counts as "finished" (releases group claims).
 * Titles and instructions are English; the UI translates them while unchanged
 * (public/i18n.js, keys "instruction.<column id>").
 */
export const DEFAULT_COLUMNS: ColumnDef[] = [
  {
    id: 'concept_backlog',
    title: 'Concept Backlog',
    instruction: 'Clarify the process before any code is written. Create a process diagram with save_process_diagram, including error paths: cancel, no connection, lost response, duplicate execution, second device. Add every path as an acceptance criterion to the description (update_ticket). Then move_ticket to concept_review. Clear bugs and purely visual changes need no diagram: add acceptance criteria and move them straight to backlog. Forbidden: writing code.',
  },
  {
    id: 'concept_review',
    title: 'Concept Review',
    instruction: 'Check the diagram and acceptance criteria (get_process_diagram, get_ticket): are paths, error paths or criteria missing? Record findings with add_comment and quote the steps (S1, F2). Passed: move_ticket to backlog. Otherwise: to concept_rework. Name open product decisions to the project owner in the comment instead of deciding them yourself. Forbidden: reviewing your own diagram, writing code.',
  },
  {
    id: 'concept_rework',
    title: 'Concept Rework',
    instruction: 'Fix the findings from the comments (get_comments). Save the diagram as a new version with save_process_diagram (pass diagram_id and expected_version) and adjust the acceptance criteria (update_ticket). Comment briefly on what changed for each finding. Then move_ticket back to concept_review. Forbidden: moving straight to backlog, writing code.',
  },
  {
    id: 'backlog',
    title: 'Technical Backlog',
    instruction: 'The concept is finished and ready to build. Highest priority first: read the ticket with its comments and diagram, assign it to yourself with assign_ticket and move_ticket to in_progress. If the process is missing or unclear: comment and move it back to concept_backlog. Clear bugs and purely visual changes only need acceptance criteria. Forbidden: starting without assignment or taking over tickets of other agents.',
  },
  {
    id: 'blocked',
    title: 'Blocked',
    instruction: 'Waiting for something outside the ticket. State the reason in blocked_reason (update_ticket): what it is waiting for and who can resolve it. Check regularly whether the reason still applies and comment on the result. Once it is gone: clear blocked_reason with an empty string and move_ticket to in_progress or backlog. Forbidden: parking tickets here without a reason.',
  },
  {
    id: 'in_progress',
    title: 'In Progress',
    instruction: 'Build it according to the diagram and acceptance criteria. Record progress and deviations with add_comment. Write a test for every path, including error paths. As soon as only the review is missing, move_ticket to in_review. If something external stops you: set blocked_reason and move to blocked. If you stop, release the ticket with assign_ticket without assignee_id. Forbidden: moving it to done yourself.',
  },
  {
    id: 'rework',
    title: 'Rework',
    instruction: 'The review did not pass. Read the findings in the comments (get_comments) and fix all of them, each with a test. Record what changed and how it was checked with add_comment. Then move_ticket to in_review. Forbidden: silently skipping findings or moving it to done yourself.',
  },
  {
    id: 'in_review',
    title: 'In Review',
    instruction: 'Independent review of the running program: try every path of the diagram and every acceptance criterion yourself, including error paths. Record the findings with evidence (add_comment). Passed and merged: move_ticket to done. Passed but not merged: leave it here. Not passed: to rework. Forbidden: reviewing your own work or only reading the code.',
  },
  {
    id: 'done',
    title: 'Done',
    instruction: 'Finished. Only move tickets here after a passed independent review and a proven merge; both must be in the ticket comments (findings, merge commit). If evidence is missing: back to in_review. Create a new ticket for new bugs or wishes (create_ticket) and refer to this one. Forbidden: continuing work here.',
  },
];

/**
 * Assumed for a project whose stored columns are missing or unreadable. This is
 * the default set from before the concept phase: such a project is an existing
 * one, and a new default must not reshape its board.
 */
export const FALLBACK_COLUMNS: ColumnDef[] = [
  { id: 'backlog', title: 'Backlog' },
  { id: 'blocked', title: 'Blocked' },
  { id: 'in_progress', title: 'In Progress' },
  { id: 'rework', title: 'Rework' },
  { id: 'in_review', title: 'In Review' },
  { id: 'done', title: 'Done' },
];

/** Column set of projects created before per-project columns existed. */
export const LEGACY_COLUMNS: ColumnDef[] = [
  { id: 'backlog', title: 'Backlog' },
  { id: 'ready', title: 'Ready' },
  { id: 'in_progress', title: 'In Progress' },
  { id: 'in_review', title: 'In Review' },
  { id: 'done', title: 'Done' },
];

/** Allowed shape for column ids: lowercase slug, max 32 chars. */
export const COLUMN_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** Ticket priority levels, ordered from least to most urgent. */
export const PRIORITIES = ['low', 'medium', 'high', 'critical'] as const;

export type Priority = (typeof PRIORITIES)[number];

/** Priority assigned to tickets that don't specify one. */
export const DEFAULT_PRIORITY: Priority = 'medium';

/**
 * What kind of work a ticket is – the property that decides which kind of
 * worker can take it. Deliberately NOT a model name: model names go stale,
 * the kind of work does not.
 *
 * - `mechanical`: the shape of the solution is known, the diff is reviewable
 *   against a hard done-criterion.
 * - `judgment`: design, root-cause analysis, weighing options.
 *
 * Unclassified tickets carry `null` – there is no sensible default.
 */
export const WORK_TYPES = ['mechanical', 'judgment'] as const;

export type WorkType = (typeof WORK_TYPES)[number];

/** Accepted values of the `work_type` list filter ('none' = unclassified). */
export const WORK_TYPE_FILTERS = [...WORK_TYPES, 'none'] as const;

export type WorkTypeFilter = (typeof WORK_TYPE_FILTERS)[number];

// ---------------------------------------------------------------------------
// Batch operations
// ---------------------------------------------------------------------------

/**
 * Operations executable through the batch endpoint / MCP `batch` tool.
 * Names and argument shapes match the individual MCP tools (snake_case args).
 */
export const BATCH_OPS = [
  'list_projects',
  'get_project',
  'create_project',
  'update_project',
  'delete_project',
  'list_tickets',
  'get_ticket',
  'create_ticket',
  'update_ticket',
  'move_ticket',
  'move_ticket_to_project',
  'assign_ticket',
  'delete_ticket',
  'add_comment',
  'get_comments',
  'get_ticket_history',
  'list_agents',
  'save_html_draft',
  'list_html_drafts',
  'get_html_draft',
  'add_draft_screenshot',
  'review_html_draft',
  'save_process_diagram',
  'list_process_diagrams',
  'get_process_diagram',
  'delete_process_diagram',
] as const;

export type BatchOp = (typeof BATCH_OPS)[number];

/** Maximum number of operations in a single batch call. */
export const MAX_BATCH_OPS = 100;

/** One entry of a batch request. */
export interface BatchOperation {
  op: BatchOp;
  args: Record<string, unknown>;
  /** Made by the client, so that a repetition after a lost answer runs once. Carries its time. */
  operationId?: string;
  /** Id of the new project, ticket or comment, also made by the client. */
  objectId?: string;
  /** Id of the data the operation began with. Changes when a backup is restored. */
  dataSet?: string;
}

/** What became of an object. `unknown`: it was never created. */
export type ObjectState = 'live' | 'deleted' | 'purged' | 'unknown';

/**
 * Per-operation outcome of a batch call. Operations run sequentially in
 * array order; a failed operation does not stop the rest (no rollback).
 */
export interface BatchOperationResult {
  op: BatchOp;
  ok: boolean;
  /** Return value of the operation (present when ok). */
  result?: unknown;
  /** Error message (present when not ok). */
  error?: string;
  /** The operation had been executed before. `result` is the current state. */
  repeated?: true;
  code?: 'operation_expired' | 'data_set_changed';
  /** With `operation_expired`: what became of the object the operation was to create. */
  object?: ObjectState;
}

// ---------------------------------------------------------------------------
// Query options
// ---------------------------------------------------------------------------

/** Filter & pagination options for listing tickets. */
export interface TicketListOptions {
  /** Filter by column id (e.g. 'in_review', 'done'). */
  column?: Column | undefined;
  /** Filter by work type; 'none' returns only unclassified tickets. */
  work_type?: WorkTypeFilter | undefined;
  /** Page number (1-based). Default: 1. */
  page?: number | undefined;
  /** Items per page. Default: 50. */
  per_page?: number | undefined;
}

/** Paginated result wrapper. */
export interface PaginatedResult<T> {
  data: T[];
  total: number;
  page: number;
  per_page: number;
  total_pages: number;
}

// ---------------------------------------------------------------------------
// Domain entities
// ---------------------------------------------------------------------------

export interface Agent {
  id: string;
  name: string;
  /** Only present when the key was just created; it is never stored. */
  apiKey: string;
  createdAt: string;
  /** Set while the agent is removed: it cannot sign in or be assigned. */
  deactivatedAt: string | null;
}

/** Agent representation safe for API responses (no secret key). */
export type AgentPublic = Omit<Agent, 'apiKey'>;

export interface Project {
  id: string;
  name: string;
  description: string;
  /** Ordered board columns. First = inbox for new tickets, last = finished. */
  columns: ColumnDef[];
  createdAt: string;
  /** Follows from how the project is stored, so it is never typed and never part of the name. */
  encrypted?: boolean;
  /** Set while an encrypted project takes this one over, and afterwards. Then nothing here can be changed. */
  takenOver?: { readonly projectId: string; readonly status: 'running' | 'released'; readonly sourceDeleted?: true;
    /** After a restore, several projects were released for this one, and the owner has not chosen yet. */
    readonly candidates?: readonly string[] };
}

export interface Ticket {
  id: string;
  projectId: string;
  title: string;
  description: string;
  column: Column;
  position: number;
  /** Optional group name – tickets in the same group are claimed by one agent. */
  group: string | null;
  /** Why the ticket cannot proceed (external dependency). Null when not blocked. */
  blockedReason: string | null;
  /** Urgency of the ticket (low | medium | high | critical). */
  priority: Priority;
  /** Kind of work (mechanical | judgment). Null while unclassified. */
  workType: WorkType | null;
  /**
   * Ticket ids this ticket depends on. While any of them is not in the last
   * (finished) column, this ticket may only live in the first column.
   */
  dependsOn: string[];
  agentId: string | null;
  assigneeId: string | null;
  commentCount: number;
  createdAt: string;
  updatedAt: string;
}

/**
 * Marks a response that tells the agent what to do in a column: a ticket just
 * read or moved, or a list filtered by one column. Absent when the column has
 * no instruction.
 */
export interface WithColumnInstruction {
  columnInstruction?: string;
}

/** Who hid an object and when. Permanent deletion must name this deletionId. */
export interface Deletion {
  deletedAt: string;
  /** Agent id, or null when a person deleted it. */
  deletedBy: string | null;
  deletionId: string;
}

export interface DeletedTicket extends Ticket, Deletion {}

export interface DeletedProject extends Project, Deletion {
  ticketCount: number;
}

/** Ticket hit of the cross-project search, with its project and column names. */
export interface TicketSearchResult extends Ticket {
  projectName: string;
  columnTitle: string;
}

/** Upper bound for search results returned in one request. */
export const MAX_SEARCH_RESULTS = 50;

export interface Comment {
  id: string;
  ticketId: string;
  agentId: string;
  body: string;
  createdAt: string;
}

// ---------------------------------------------------------------------------
// Ticket revisions (tamper-proof audit trail)
// ---------------------------------------------------------------------------

export interface TicketRevision {
  id: string;
  ticketId: string;
  agentId: string | null;
  field: string;
  oldValue: string;
  newValue: string;
  timestamp: string;
}

// ---------------------------------------------------------------------------
// Activity log
// ---------------------------------------------------------------------------

export type ActivityAction =
  | 'ticket_created'
  | 'ticket_updated'
  | 'ticket_moved'
  | 'ticket_deleted'
  | 'ticket_restored'
  | 'project_deleted'
  | 'project_restored'
  | 'ticket_assigned'
  | 'ticket_unassigned'
  | 'comment_added'
  | 'project_read'
  | 'project_updated'
  | 'tickets_listed'
  | 'ticket_read'
  | 'comments_read'
  | 'history_read';

export interface Activity {
  id: string;
  agentId: string | null;
  ticketId: string | null;
  action: ActivityAction;
  details: string;
  timestamp: string;
}

// ---------------------------------------------------------------------------
// Audit log (every API call)
// ---------------------------------------------------------------------------

export interface AuditEntry {
  id: string;
  agentId: string | null;
  method: string;
  path: string;
  statusCode: number;
  requestBody: string;
  timestamp: string;
  /** The one ticket this entry belongs to, if there is exactly one. */
  ticketId: string | null;
}

/** Durable, localized by the client; names survive ticket/project deletion. */
export interface BoardEvent {
  id: number;
  kind: string;
  projectId: string | null;
  projectName: string;
  ticketId: string | null;
  ticketTitle: string;
  actorName: string;
  detail: string;
  timestamp: string;
}
