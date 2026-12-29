// ---------------------------------------------------------------------------
// Agentboard – Business / Service layer
//
// ALL business operations go through this class.
// Both REST routes and MCP tools call these methods.
// This is the ONLY layer that touches the database directly.
// ---------------------------------------------------------------------------

import { randomUUID } from 'node:crypto';
import { HtmlDraftService, type ScreenshotInput } from './html-drafts.js';
import { ProcessDiagramService } from './process-diagrams.js';
import { DeviceSignInService } from './device-sign-in.js';
import { E2eProjectService, fieldsOf, SavedCopyChangedError } from './e2e-projects.js';
import { checkOperationIds, OperationService } from './operations.js';
import { RestoreService } from './restore.js';
import { OwnerVaultService } from './owner-vault.js';
import { ProjectDirectoryService } from './project-directory.js';
import { OwnerKeyService } from './owner-keys.js';
import { fingerprint, keyId } from '../e2e/keys.js';
import { readSource, readSourceFile, readSourceVersion, WriteProtectedError } from './takeover-source.js';
import type { AccessState, Takeover } from '../e2e/access.js';
import type { ChainHead } from '../e2e/entry.js';
import type { TakeoverSource } from '../e2e/takeover-source.js';
import { reopenColumn, waitingColumns, withoutShownInstruction } from '../columns.js';
import type { AgentboardDB } from '../db/database.js';
import { pubsub, EVENTS } from '../graphql/pubsub.js';
import { BATCH_OPS, COLUMN_ID_RE, DEFAULT_COLUMNS, DEFAULT_PRIORITY, MAX_BATCH_OPS, MAX_COLUMN_INSTRUCTION, MAX_SEARCH_RESULTS, PRIORITIES, WORK_TYPES, WORK_TYPE_FILTERS } from '../types.js';
import type {
  Agent,
  AgentPublic,
  BatchOp,
  BatchOperation,
  BatchOperationResult,
  BoardEvent,
  Project,
  Ticket,
  Comment,
  Activity,
  ActivityAction,
  AuditEntry,
  DeletedProject,
  DeletedTicket,
  TicketRevision,
  Column,
  ColumnDef,
  TicketListOptions,
  PaginatedResult,
  Priority,
  WorkType,
  WorkTypeFilter,
  RuntimeReport,
  RuntimeStatus,
  TicketSearchResult,
  WithColumnInstruction,
} from '../types.js';
import { NotFoundError, ValidationError, DuplicateError, ConflictError } from './errors.js';
import { isNonEmpty } from '../strings.js';
import { KEY_VARIABLES, MIN_KEY_LENGTH, generateKey, hashSecret, type EnvironmentKeys, type ManagedKey } from '../credentials.js';
import { REMOVED, redactActivity, redactAudit, redactBoardEvent, type PurgeSubject } from './purge.js';

const MAX_COLUMNS = 20;

/**
 * Ids of a project's first (inbox) and last (done) column. Projects always
 * have at least two columns (validated on create/update, DEFAULT_COLUMNS when
 * unset), which the tuple assertions encode in this one place.
 */
function columnBounds(project: Project): { first: Column; last: Column } {
  const [first] = project.columns as [ColumnDef];
  const [last] = project.columns.slice(-1) as [ColumnDef];
  return { first: first.id, last: last.id };
}

const idsOf = (project: Project): Column[] => project.columns.map((c) => c.id);

/**
 * Old and new text of every instruction that differs, including those lost with
 * a removed column, so that the audit log can restore an overwritten one.
 */
function changedInstructions(before: ColumnDef[], after: ColumnDef[]): { column: Column; oldValue: string; newValue: string }[] {
  const textIn = (columns: ColumnDef[], id: Column): string => columns.find((c) => c.id === id)?.instruction ?? '';
  return [...new Set([...before, ...after].map((c) => c.id))]
    .map((column) => ({ column, oldValue: textIn(before, column), newValue: textIn(after, column) }))
    .filter(({ oldValue, newValue }) => oldValue !== newValue);
}

/** The column's instruction as a response field; empty when it has none. */
function instructionOf(project: Project, column: Column): WithColumnInstruction {
  const instruction = project.columns.find((c) => c.id === column)?.instruction;
  return isNonEmpty(instruction) ? { columnInstruction: instruction } : {};
}

const RUNTIME_HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Validates an optional runtime counter, defaulting an absent one to 0. */
function optionalCount(value: number | undefined, field: string): number {
  if (value === undefined) return 0;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 1000) {
    throw new ValidationError(`Invalid "${field}" field`);
  }
  return value;
}

export class BoardService {
  readonly htmlDrafts: HtmlDraftService;
  readonly processDiagrams: ProcessDiagramService;
  /** End-to-end encrypted projects. */
  readonly e2e: E2eProjectService;
  /** Protected keys of the owner, for new computers. */
  readonly ownerVault: OwnerVaultService;
  /** New keys of the owner. */
  readonly ownerKeys: OwnerKeyService;
  /** Agents that need their key pair besides the API key. */
  readonly devices: DeviceSignInService;
  /** Signed by the owner: which projects are encrypted and which are not. */
  readonly directory: ProjectDirectoryService;
  /** Recognises repeated operations. */
  readonly operations: OperationService;
  /** Brings projects back after a backup was restored. */
  readonly restore: RestoreService;
  constructor(private db: AgentboardDB) {
    this.devices = new DeviceSignInService(db, (agentId, detail) => {
      this.credentialsChanged();
      const { name } = this.getAgentById(agentId);
      this.boardEvent('agent_blocked', null, undefined, undefined, name);
      this.audit(agentId, 'BLOCK', `agent '${name}'`, detail);
    });
    this.e2e = new E2eProjectService(
      db,
      (agentId, action, resource, details) => { this.audit(agentId, action, resource, details); },
      {
        approve: (agentId, keys): void => {
          this.devices.approve(agentId, keys);
          this.credentialsChanged();
        },
        issue: (agentId, keys): Agent & { access: string } => {
          // First: it refuses whoever may not have a new key
          const access = this.devices.start(agentId, keys);
          return { ...this.issueKey(agentId), access };
        },
      },
      (name, id) => this.createAgent(name, null, id),
      { check: (sourceId): void => { this.requireProject(sourceId); }, changed: (takeover): void => { this.takeoverChanged(takeover); } },
    );
    this.ownerVault = new OwnerVaultService(db, () => this.e2e.requireOwner(), (number, isReplacement) => {
      this.audit(null, isReplacement ? 'REPLACE' : 'CREATE', `owner vault ${String(number)}`);
      if (isReplacement) this.boardEvent('owner_vault_replaced', null, undefined, undefined, String(number));
    });
    this.directory = new ProjectDirectoryService(db, () => this.e2e.requireOwner(), (version) => { this.audit(null, 'SIGN', `project directory ${String(version)}`); },
      (id, { as, of }) => {
        if (as !== 'target' && this.e2e.isCheckable(id)) throw new ConflictError('This project can be checked, so it is decided in the project itself');
        if (as === 'target' && this.e2e.takeoverOf(id)?.candidates?.includes(of as string) !== true) throw new ConflictError('Only one of several released projects can be chosen');
      },
      ({ as, of }, id) => { if (as !== 'uncheckable') this.takeoverChanged(as === 'target' ? { source: id, status: 'released' } : { source: of as string, status: 'rejected' }); });
    this.operations = new OperationService(db, pubsub, (op, args, actorId, objectId) => this.dispatchBatchOp(op, args, actorId, objectId),
      (agentId, action, resource, ticketId) => { this.audit(agentId, action, resource, undefined, ticketId ?? undefined); });
    this.restore = new RestoreService(db, this.e2e, (agentId, action, resource, details) => { this.audit(agentId, action, resource, details); }, (takeover) => { this.takeoverChanged(takeover); });
    this.ownerKeys = new OwnerKeyService(db, this.e2e, this.ownerVault, (owner) => {
      this.audit(null, owner === null ? 'DELETE' : 'REPLACE', `owner key ${owner === null ? '' : keyId(owner)}`.trim());
      if (owner !== null) this.boardEvent('owner_keys_changed', null, undefined, undefined, fingerprint(owner));
    });
    const requireWritable = (projectId: string): void => { this.requireWritable(projectId); };
    this.htmlDrafts = new HtmlDraftService(db, (projectId, ticketId, actorId, detail) => {
      this.audit(actorId, 'HTML_DRAFT', `/projects/${projectId}/tickets/${ticketId}`, detail, ticketId);
      this.boardEvent('ticket_updated', actorId, this.requireTicket(projectId, ticketId), undefined, detail);
    }, requireWritable);
    this.processDiagrams = new ProcessDiagramService(db, (projectId, ticketId, actorId, detail) => {
      this.audit(actorId, 'PROCESS_DIAGRAM', `/projects/${projectId}/tickets/${ticketId}`, detail, ticketId);
      this.boardEvent('ticket_updated', actorId, this.requireTicket(projectId, ticketId), undefined, detail);
    }, requireWritable);
  }

  private boardEvent(kind: string, actorId: string | null, ticket?: Ticket, project?: Project, detail?: string): void {
    const owner = project ?? (ticket ? this.db.getProject(ticket.projectId) : undefined);
    const event = this.db.logBoardEvent({
      kind,
      projectId: owner?.id ?? null,
      projectName: owner?.name ?? '',
      ticketId: ticket?.id ?? null,
      ticketTitle: ticket?.title ?? '',
      actorName: isNonEmpty(actorId) ? this.db.getAgentById(actorId)?.name ?? '' : '',
      detail: detail ?? (ticket ? owner?.columns.find(column => column.id === ticket.column)?.title ?? ticket.column : ''),
    });
    pubsub.publish(EVENTS.BOARD_EVENT_ADDED, { boardEventAdded: event });
  }


  // -------------------------------------------------------------------------
  // Business audit logging (DORA/BaFin compliant)
  // Logs WHO did WHAT on WHICH resource, at the business level.
  // -------------------------------------------------------------------------

  private audit(agentId: string | null, action: string, resource: string, details?: string, ticketId?: string): void {
    const entry = this.db.logAudit(agentId, action, resource, 200, details ?? '', ticketId ?? null);
    pubsub.publish(EVENTS.AUDIT_ADDED, {
      auditAdded: {
        id: entry.id,
        agentId: entry.agentId,
        method: entry.method,
        path: entry.path,
        statusCode: entry.statusCode,
        requestBody: entry.requestBody,
        timestamp: entry.timestamp,
      },
    });
  }

  // -------------------------------------------------------------------------
  // Settings / Admin key
  // -------------------------------------------------------------------------

  /**
   * Takes over keys from the environment. They win over stored ones, and a
   * changed admin key ends every browser session, like the reset command.
   */
  applyEnvironmentKeys(keys: EnvironmentKeys): void {
    for (const kind of ['admin', 'runtime'] as const) {
      const key = keys[kind];
      if (key === undefined) {
        this.db.deleteSetting(`${kind}_key_from_environment`);
        continue;
      }
      const previous = this.db.getSetting(`${kind}_key_hash`);
      if (previous !== hashSecret(key)) this.storeKey(kind, key);
      if (kind === 'admin') this.db.deleteSetting('admin_key_next_hash');
      this.db.setSetting(`${kind}_key_from_environment`, '1');
    }
  }

  hasKey(kind: ManagedKey): boolean {
    return this.db.getSetting(`${kind}_key_hash`) !== undefined;
  }

  /**
   * Checks an admin key. The first use of an announced new key makes it the
   * only valid one, so a lost answer never locks anyone out.
   */
  isAdminKey(key: string): boolean {
    const hash = hashSecret(key);
    if (hash === this.db.getSetting('admin_key_hash')) return true;
    if (hash !== this.db.getSetting('admin_key_next_hash')) return false;
    this.db.transaction(() => {
      this.db.setSetting('admin_key_hash', hash);
      this.db.deleteSetting('admin_key_next_hash');
    });
    this.audit(null, 'REPLACE', 'admin key');
    return true;
  }

  isRuntimeKey(key: string): boolean {
    return hashSecret(key) === this.db.getSetting('runtime_key_hash');
  }

  // -------------------------------------------------------------------------
  // Browser sessions
  // -------------------------------------------------------------------------

  /** Returns a new session token for a valid admin key. */
  signIn(adminKey: unknown): string | undefined {
    if (typeof adminKey !== 'string' || !this.isAdminKey(adminKey)) return undefined;
    const token = randomUUID();
    this.db.createSession(token);
    return token;
  }

  hasSession(token: string): boolean {
    return this.db.hasSession(token);
  }

  /** Of everything a client can show before its encrypted connection is open: API keys, sessions of people and pairing codes. */
  credentialHashes(): string[] {
    return [...this.db.credentialHashes(), ...this.db.e2e.openPairings().map(hashSecret)];
  }

  signOut(token: string): void {
    this.db.deleteSession(token);
    this.credentialsChanged();
  }

  /** Announces a new admin key. The current one works until the new one is used. */
  announceAdminKey(newKey: unknown): void {
    const key = this.validateNewAdminKey(newKey);
    this.db.setSetting('admin_key_next_hash', hashSecret(key));
    this.audit(null, 'ANNOUNCE', 'new admin key');
  }

  /** Replaces the admin key at once and signs every browser out. */
  replaceAdminKeyNow(newKey: unknown): void {
    this.storeKey('admin', this.validateNewAdminKey(newKey));
    this.audit(null, 'REPLACE', 'admin key', 'all browser sessions ended');
    this.credentialsChanged();
  }

  /** Creates a key and returns it once. Used by the command on the server. */
  resetKey(kind: ManagedKey): string {
    this.requireKeyNotFromEnvironment(kind);
    const key = generateKey(kind);
    this.storeKey(kind, key);
    this.audit(null, 'REPLACE', `${kind} key`, 'by command on the server');
    return key;
  }

  /**
   * Ends every access a restored backup contains, before the server starts again.
   * Agents keep their tickets, and encrypted projects wait for their owner.
   */
  beginAfterRestore(environment: EnvironmentKeys): Partial<Record<ManagedKey, string>> {
    return this.db.transaction(() => {
      // Also forgets that keys came from the environment when the backup was made
      this.applyEnvironmentKeys(environment);
      this.db.deleteAllSessions();
      this.restore.begin();
      return {
        ...(environment.admin === undefined ? { admin: this.resetKey('admin') } : {}),
        ...(environment.runtime === undefined ? { runtime: this.resetKey('runtime') } : {}),
      };
    });
  }

  private storeKey(kind: ManagedKey, key: string): void {
    this.db.transaction(() => {
      this.db.setSetting(`${kind}_key_hash`, hashSecret(key));
      if (kind === 'admin') {
        this.db.deleteSetting('admin_key_next_hash');
        this.db.deleteAllSessions();
      }
    });
  }

  private validateNewAdminKey(value: unknown): string {
    this.requireKeyNotFromEnvironment('admin');
    // Printable ASCII only: anything else cannot be sent in a header.
    if (typeof value !== 'string' || value.length < MIN_KEY_LENGTH || value.length > 200 || !/^[\x21-\x7e]+$/.test(value)) {
      throw new ValidationError(`The new admin key must have ${String(MIN_KEY_LENGTH)} to 200 characters without spaces`);
    }
    if (hashSecret(value) === this.db.getSetting('admin_key_hash')) {
      throw new ValidationError('The new admin key must differ from the current one');
    }
    return value;
  }

  private requireKeyNotFromEnvironment(kind: ManagedKey): void {
    if (this.db.getSetting(`${kind}_key_from_environment`) === undefined) return;
    const name = KEY_VARIABLES[kind];
    throw new ConflictError(`This key is set by ${name}. Change ${name} and restart the server.`);
  }

  /** Tells the server to close open connections whose credentials ended. */
  private credentialsChanged(): void {
    pubsub.publish(EVENTS.CREDENTIALS_CHANGED, {});
  }

  reportRuntime(input: Partial<Omit<RuntimeReport, 'reportedAt'>> | null | undefined): RuntimeStatus {
    const report = input ?? {};
    if (typeof report.host !== 'string' || !RUNTIME_HOST_RE.test(report.host)) {
      throw new ValidationError('Invalid "host" field');
    }
    const fields = [
      'workingCodex', 'workingClaude', 'workingOpenCode',
      'idleCodex', 'idleClaude', 'idleOpenCode',
    ] as const;
    for (const field of fields) {
      const value = report[field];
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 1000) {
        throw new ValidationError(`Invalid "${field}" field`);
      }
    }
    // Cursor counts only exist in newer collectors. Treat them as optional so a
    // host still running the previous collector keeps reporting during a rollout.
    const cursor = {
      workingCursor: optionalCount(report.workingCursor, 'workingCursor'),
      idleCursor: optionalCount(report.idleCursor, 'idleCursor'),
    };
    const wasWorking = this.getRuntimeStatus().working > 0;
    this.db.upsertRuntimeReport({ ...(report as Omit<RuntimeReport, 'reportedAt'>), ...cursor });
    const updatedStatus = this.getRuntimeStatus();
    const existingStart = this.db.getSetting('runtime_work_started_at');
    if (updatedStatus.working > 0 && (!wasWorking || existingStart === undefined)) {
      this.db.setSetting('runtime_work_started_at', new Date().toISOString());
    } else if (updatedStatus.working === 0 && existingStart !== undefined) {
      this.db.deleteSetting('runtime_work_started_at');
    }
    const status = this.getRuntimeStatus();
    pubsub.publish(EVENTS.RUNTIME_STATUS_CHANGED, { runtimeStatusChanged: status });
    return status;
  }

  getRuntimeStatus(): RuntimeStatus {
    const hosts = this.db.getRuntimeReports();
    const working = hosts.reduce(
      (sum, host) => sum + host.workingCodex + host.workingClaude + host.workingOpenCode + host.workingCursor,
      0,
    );
    const workingSince = working > 0 ? this.db.getSetting('runtime_work_started_at') ?? null : null;
    return {
      working,
      idle: hosts.reduce(
        (sum, host) => sum + host.idleCodex + host.idleClaude + host.idleOpenCode + host.idleCursor,
        0,
      ),
      codexWorking: hosts.reduce((sum, host) => sum + host.workingCodex, 0),
      claudeWorking: hosts.reduce((sum, host) => sum + host.workingClaude, 0),
      openCodeWorking: hosts.reduce((sum, host) => sum + host.workingOpenCode, 0),
      cursorWorking: hosts.reduce((sum, host) => sum + host.workingCursor, 0),
      workingSince,
      workingForSeconds: workingSince === null
        ? 0
        : Math.max(0, Math.floor((Date.now() - Date.parse(workingSince)) / 1000)),
      hosts,
    };
  }

  // -------------------------------------------------------------------------
  // Agents
  // -------------------------------------------------------------------------

  /** With `id` only for an agent that a restored backup does not know. */
  createAgent(name: string, actorId?: string | null, id?: string): Agent {
    if (typeof name !== 'string' || name.trim().length === 0) {
      throw new ValidationError('Missing or invalid "name" field');
    }
    try {
      const agent = this.db.createAgent(name.trim(), id);
      this.publishAgent(agent.id);
      this.boardEvent('agent_created', actorId ?? null, undefined, undefined, agent.name);
      this.audit(actorId ?? null, 'CREATE', `agent '${agent.name}'`);
      return agent;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : '';
      if (message.includes('UNIQUE')) {
        throw new DuplicateError(this.db.isNameOfRemovedAgent(name.trim())
          ? `Agent "${name.trim()}" was removed earlier. Reactivate it instead`
          : `Agent name "${name}" is already taken`);
      }
      throw err;
    }
  }

  /** All agents, removed ones included, so that authors keep their name. */
  getAllAgents(): AgentPublic[] {
    return this.db.getAllAgents();
  }

  /** Agents that can be assigned, as seen by other agents. */
  getActiveAgents(actorId?: string | null): AgentPublic[] {
    const agents = this.db.getAllAgents().filter((agent) => agent.deactivatedAt === null);
    if (isNonEmpty(actorId)) this.audit(actorId, 'LIST', 'agents', `${agents.length} agents`);
    return agents;
  }

  getAgentById(id: string): AgentPublic {
    const agent = this.db.getAgentById(id);
    if (!agent) throw new NotFoundError('Agent not found');
    return agent;
  }

  getAgentByApiKey(apiKey: string): AgentPublic | undefined {
    const signedIn = this.devices.agentOf(apiKey);
    if (signedIn !== undefined) return signedIn;
    const agent = this.db.getAgentByApiKey(apiKey);
    // With agentboard-client the key alone is not enough: it could have been copied
    return agent !== undefined && this.devices.needsSignIn(agent.id) ? undefined : agent;
  }

  /**
   * Removes an agent: its key and connections stop working and its tickets
   * become free. Name, comments and authorship stay.
   */
  deactivateAgent(id: string, actorId: string | null = null): void {
    const agent = this.getAgentById(id);
    // A restore has only ended its access. Now it loses its tickets as well
    if (agent.deactivatedAt !== null && !this.db.restores.resume(id)) return;
    pubsub.afterwards(() => { this.db.transaction(() => {
      this.db.deactivateAgent(id);
      this.devices.remove(id);
      this.db.e2e.removePairings(id);
      for (const ticket of this.db.getAssignedTickets(id)) {
        // A takeover compares with this state, so there it only ends if the takeover is rejected
        if (this.e2e.takeoverOf(ticket.projectId) === undefined) this.releaseTicket(ticket);
        else this.db.voidAssignment(ticket.id);
      }
    }); });
    this.credentialsChanged();
    this.boardEvent('agent_deleted', actorId, undefined, undefined, agent.name);
    this.audit(actorId, 'DEACTIVATE', `agent '${agent.name}'`, actorId === id ? 'by itself' : undefined);
    this.publishAgent(id);
  }

  /** Lets a removed agent back in, with a new key and the same id. */
  reactivateAgent(id: string): Agent {
    const existing = this.getAgentById(id);
    if (existing.deactivatedAt === null) throw new ConflictError(`Agent "${existing.name}" is active`);
    const agent = this.db.issueAgentKey(id);
    this.boardEvent('agent_created', null, undefined, undefined, agent.name);
    this.audit(null, 'REACTIVATE', `agent '${agent.name}'`);
    this.publishAgent(id);
    return agent;
  }

  /** Issues a new key for a lost or leaked one. The old key stops at once. */
  replaceAgentKey(id: string): Agent {
    const existing = this.getAgentById(id);
    if (existing.deactivatedAt !== null) throw new ConflictError(`Agent "${existing.name}" was removed. Reactivate it instead`);
    if (this.devices.needsSignIn(id)) throw new ConflictError(`Agent "${existing.name}" uses agentboard-client. Set it up again with a new pairing code, or remove it first`);
    return this.issueKey(id);
  }

  private issueKey(id: string): Agent {
    const agent = this.db.issueAgentKey(id);
    this.credentialsChanged();
    this.audit(null, 'REPLACE', `key of agent '${agent.name}'`);
    return agent;
  }

  private publishAgent(id: string): void {
    pubsub.publish(EVENTS.AGENT_CHANGED, { agentChanged: this.getAgentById(id) });
  }

  /** Takes the assignee off a ticket, as a logged change. */
  private releaseTicket(ticket: Ticket): void {
    const released = this.db.assignTicket(ticket.projectId, ticket.id, null, null) as Ticket;
    this.logAndPublishActivity(null, ticket.projectId, ticket.id, 'ticket_unassigned', 'Unassigned ticket');
    pubsub.publish(EVENTS.TICKET_UPDATED, { ticketUpdated: released, projectId: ticket.projectId });
  }

  // -------------------------------------------------------------------------
  // Projects
  // -------------------------------------------------------------------------

  createProject(
    name: string,
    description?: string,
    actorId?: string | null,
    columns?: unknown,
    id?: string,
  ): Project {
    if (typeof name !== 'string' || name.trim().length === 0) {
      throw new ValidationError('Missing or invalid "name" field');
    }
    const cols = columns !== undefined ? this.validateColumnsInput(columns) : DEFAULT_COLUMNS;
    const project = this.db.createProject(name.trim(), description ?? '', cols, id);
    pubsub.publish(EVENTS.PROJECT_CHANGED, { projectChanged: project });
    this.boardEvent('project_created', actorId ?? null, undefined, project);
    this.audit(actorId ?? null, 'CREATE', `project '${project.name}'`);
    return project;
  }

  /**
   * Update project metadata and/or its board columns.
   * Columns can only be removed while no ticket is still in them.
   * A column sent without `instruction` keeps the stored one (clients that do
   * not know the field must not delete it); an empty string clears it.
   */
  updateProject(
    id: string,
    updates: { name?: string; description?: string; columns?: unknown },
    actorId?: string | null,
  ): Project {
    this.requireWritable(id);
    const existing = this.requireProject(id);

    if (updates.name !== undefined && (typeof updates.name !== 'string' || updates.name.trim().length === 0)) {
      throw new ValidationError('Invalid "name" field');
    }
    if (updates.description !== undefined && typeof updates.description !== 'string') {
      throw new ValidationError('Invalid "description" field');
    }

    const cleanUpdates: { name?: string; description?: string; columns?: ColumnDef[] } = {};
    if (typeof updates.name === 'string') cleanUpdates.name = updates.name.trim();
    if (typeof updates.description === 'string') cleanUpdates.description = updates.description;

    if (updates.columns !== undefined) {
      const cols = this.validateColumnsInput(updates.columns, existing.columns);
      const newIds = new Set(cols.map((c) => c.id));

      // Tickets must never end up in a column that no longer exists.
      const tickets = this.db.getTicketsByProject(id, { per_page: 100000 }).data;
      const stranded = new Map<string, number>();
      for (const t of tickets) {
        if (!newIds.has(t.column)) {
          stranded.set(t.column, (stranded.get(t.column) ?? 0) + 1);
        }
      }
      if (stranded.size > 0) {
        const detail = [...stranded.entries()].map(([col, n]) => `"${col}" (${n} ticket${n !== 1 ? 's' : ''})`).join(', ');
        throw new ValidationError(
          `Cannot remove column(s) still containing tickets: ${detail}. Move those tickets to another column first.`,
        );
      }
      cleanUpdates.columns = cols;
    }

    const project = this.db.updateProject(existing.id, cleanUpdates);
    if (!project) throw new NotFoundError('Project not found');

    pubsub.publish(EVENTS.PROJECT_CHANGED, { projectChanged: project });
    this.boardEvent('project_updated', actorId ?? null, undefined, project);
    this.audit(actorId ?? null, 'UPDATE', `project '${project.name}'`, JSON.stringify({
      ...cleanUpdates,
      columns: cleanUpdates.columns?.map((c) => c.id),
      changedInstructions: cleanUpdates.columns && changedInstructions(existing.columns, cleanUpdates.columns),
    }));
    return project;
  }

  getAllProjects(actorId?: string | null): Project[] {
    const projects = this.db.getAllProjects();
    if (isNonEmpty(actorId)) this.audit(actorId, 'LIST', 'projects', `${projects.length} projects`);
    return projects.map((project) => this.withState(project));
  }

  getProject(id: string, actorId?: string | null): Project {
    const project = this.db.getProject(id);
    if (!project) throw new NotFoundError('Project not found');
    if (isNonEmpty(actorId)) {
      this.audit(actorId, 'READ', `project '${project.name}'`);
      this.logAndPublishActivity(actorId, id, null, 'project_read', `Read project '${project.name}'`);
    }
    return this.withState(project);
  }

  deleteProject(id: string, actorId?: string | null): void {
    this.requireWritable(id);
    const project = this.db.getProject(id);
    if (!project) throw new NotFoundError('Project not found');
    this.db.deleteProject(id, actorId ?? null);
    this.db.logActivity(actorId ?? null, null, 'project_deleted', 'Deleted project', id);
    pubsub.publish(EVENTS.PROJECT_CHANGED, { projectChanged: project });
    this.boardEvent('project_deleted', actorId ?? null, undefined, project);
    this.audit(actorId ?? null, 'DELETE', `project '${project.name}'`);
  }

  // -------------------------------------------------------------------------
  // Takeover into an encrypted project
  // -------------------------------------------------------------------------

  /** Every change of a readable project passes here first. Its takeover locks it for good, unless it is rejected. */
  private requireWritable(projectId: string): void {
    const takenOver = this.e2e.takeoverOf(projectId);
    if (takenOver !== undefined) throw new WriteProtectedError(takenOver);
  }

  private withState(project: Project): Project {
    const takenOver = this.e2e.takeoverOf(project.id);
    return { ...project, encrypted: false, ...(takenOver === undefined ? {} : { takenOver }) };
  }

  private takeoverChanged({ source, status }: Takeover): void {
    if (status === 'rejected' && this.e2e.takeoverOf(source) === undefined) for (const ticket of this.db.getVoidAssignments(source)) this.releaseTicket(ticket);
    this.audit(null, 'TAKEOVER', `project ${source}`, status);
    const project = this.db.getProject(source);
    if (project !== undefined) pubsub.publish(EVENTS.PROJECT_CHANGED, { projectChanged: project });
  }

  /** Everything the owner needs to take over a readable project, in several parts if it is large. */
  getTakeoverSource(id: string, from: number): TakeoverSource & { next: number | null } {
    if (!Number.isSafeInteger(from) || from < 0) throw new ValidationError('Invalid "from" value');
    const project = this.requireProject(id);
    this.audit(null, 'READ', `project ${id}`, 'for a takeover');
    return readSource(this.db, project, this.e2e.takeoverOf(id)?.projectId ?? null, from);
  }

  /** Large content of the project above, one at a time. */
  getTakeoverFile(id: string, draftId: string, version: number, screenshotId?: string): ReturnType<typeof readSourceFile> {
    return readSourceFile(this.db, this.requireProject(id).id, draftId, version, screenshotId);
  }

  /** An earlier version of a draft or process diagram, to compare a copy with it. */
  getTakeoverVersion(id: string, objectId: string, version: number): ReturnType<typeof readSourceVersion> {
    return readSourceVersion(this.db, this.requireProject(id).id, objectId, version);
  }

  /** Lets in an agent whose own computer was restored from a backup. */
  unblockAgent(id: string, input: unknown): void {
    const { name } = this.getAgentById(id);
    this.devices.unblock(id, input, this.e2e.requireOwner());
    this.audit(null, 'UNBLOCK', `agent '${name}'`);
  }

  /**
   * Active agents, for the owner to invite. Those with `paired` already work through the
   * client, those with `suspended` lost their access when a backup of the server was restored.
   */
  getInvitableAgents(): { id: string; name: string; paired: boolean; suspended?: true; blocked?: ReturnType<DeviceSignInService['blocked']> }[] {
    const suspended = new Set(this.db.restores.suspended().map(({ id }) => id));
    return this.db.getAllAgents().filter((agent) => agent.deactivatedAt === null || suspended.has(agent.id)).map(({ id, name }) => {
      const blocked = this.devices.blocked(id);
      return { id, name, paired: this.devices.needsSignIn(id), ...(suspended.has(id) ? { suspended: true } : {}), ...(blocked === undefined ? {} : { blocked }) };
    });
  }

  /**
   * Deletes the archive for good. The decision is a signed entry of the encrypted project, stored
   * in the same transaction, so that it is still known after a backup was restored. Once it is
   * there, the call needs no entry and only removes what is left or has come back. Then `head` is
   * the state of the encrypted project that was compared: the readable one could be the last copy
   * of what was removed there since.
   */
  deleteTakenOverProject(id: string, input: unknown): { wiped: boolean; head: ChainHead | null } {
    const { project_id: projectId, submission, head: compared, saved } = input as { project_id?: unknown; submission?: unknown; head?: unknown; saved?: unknown };
    const takenOver = this.e2e.takeoverOf(id);
    if (takenOver?.candidates !== undefined) throw new ConflictError('This project was released to several encrypted ones. Choose the one that counts first');
    if (takenOver?.status !== 'released' || takenOver.projectId !== projectId) throw new ConflictError('Only a project whose takeover was released can be deleted this way');
    if (submission === undefined && takenOver.sourceDeleted !== true) throw new ConflictError('The signed entry that deletes the old project is missing');
    const copy = saved === undefined ? undefined : fieldsOf(saved);
    if (copy !== undefined && typeof copy['id'] !== 'string') throw new ValidationError('Invalid "saved" value');
    const project = this.db.getProject(id);
    const isThere = project !== undefined || this.db.getDeletedProject(id) !== undefined;
    if (submission === undefined && isThere && (this.e2e.stateOf(takenOver.projectId) as AccessState).head.hash !== compared) throw new ConflictError('The encrypted project was changed since it was compared with the old one. Compare them again');
    // Nothing was added to it since the takeover, so marking and removing it is one step
    const remove = (): void => {
      // The only other place of what the takeover does not have
      if (copy !== undefined && isThere && this.e2e.stateOf(copy['id'] as string)?.head.hash !== copy['head']) throw new SavedCopyChangedError('The project with what was saved from the old project was changed since it was checked. Nothing was deleted');
      this.db.deleteProject(id, null);
      const deleted = this.db.getDeletedProject(id);
      if (deleted !== undefined) this.removeProject(deleted);
    };
    const head = submission === undefined ? null : this.e2e.append(takenOver.projectId, submission, 'person', remove);
    if (submission === undefined) this.db.transaction(remove);
    if (project !== undefined) pubsub.publish(EVENTS.PROJECT_CHANGED, { projectChanged: project });
    return { wiped: this.db.scrubIfPending(), head };
  }

  // -------------------------------------------------------------------------
  // Trash: view, restore, delete for good. People only, never agents.
  // -------------------------------------------------------------------------

  getDeletedProjects(): DeletedProject[] {
    return this.db.getDeletedProjects();
  }

  restoreProject(id: string): Project {
    if (!this.db.getDeletedProject(id)) throw new NotFoundError('Deleted project not found');
    pubsub.afterwards(() => { this.db.transaction(() => {
      this.db.restoreProject(id);
      for (const ticket of this.db.getVoidAssignments(id)) this.releaseTicket(ticket);
      this.db.logActivity(null, null, 'project_restored', 'Restored project', id);
    }); });
    const project = this.requireProject(id);
    pubsub.publish(EVENTS.PROJECT_CHANGED, { projectChanged: project });
    this.boardEvent('project_restored', null, undefined, project);
    this.audit(null, 'RESTORE', `project '${project.name}'`);
    return project;
  }

  /** Returns false while old copies still wait to be wiped from the database file. */
  purgeProject(id: string, deletionId: unknown): boolean {
    const project = this.db.getDeletedProject(id);
    if (!project) throw new NotFoundError('Only deleted projects can be removed for good');
    this.requireSameDeletion(project.deletionId, deletionId);
    this.removeProject(project);
    return this.db.scrubIfPending();
  }

  private removeProject(project: DeletedProject): void {
    const tickets = this.db.getTicketsForPurge(project.id);
    const names = this.db.getAllBoardEvents().filter((event) => event.projectId === project.id).map((event) => event.projectName);
    this.db.transaction(() => {
      this.redactLogs({
        ticketIds: new Set(tickets.map((ticket) => ticket.id)),
        titles: new Set(tickets.flatMap((ticket) => this.titlesOf(ticket))),
        projectId: project.id,
        projectNames: new Set([project.name, ...names].filter((name) => name !== '')),
      });
      this.db.purgeProject(project);
    });
    this.audit(null, 'PURGE', `project ${project.id}`);
  }

  getDeletedTickets(projectId: string): DeletedTicket[] {
    this.requireProject(projectId);
    return this.db.getDeletedTickets(projectId);
  }

  /** A deleted ticket with everything that would come back with it. */
  getDeletedTicket(projectId: string, ticketId: string): {
    ticket: DeletedTicket; comments: Comment[]; revisions: TicketRevision[]; drafts: string[]; processDiagrams: string[];
  } {
    const ticket = this.requireDeletedTicket(projectId, ticketId);
    return {
      ticket,
      comments: this.db.getCommentsByTicket(ticket.id),
      revisions: this.db.getRevisionsByTicket(ticket.id),
      drafts: [...new Set(this.db.listHtmlDrafts(ticket.id).map((draft) => draft.title))],
      processDiagrams: [...new Set(this.db.listProcessDiagrams(ticket.id).map((diagram) => diagram.title))],
    };
  }

  /** Brings a ticket back into the first column, without its old assignee. */
  restoreTicket(projectId: string, ticketId: string): Ticket {
    this.requireWritable(projectId);
    const deleted = this.requireDeletedTicket(projectId, ticketId);
    const { first } = columnBounds(this.requireProject(projectId));
    const ticket = this.db.transaction(() => {
      this.db.restoreTicket(deleted);
      if (isNonEmpty(deleted.assigneeId)) this.db.assignTicket(projectId, deleted.id, null, null);
      return this.db.moveTicket(projectId, deleted.id, first, null) as Ticket;
    });
    this.logAndPublishActivity(null, projectId, ticket.id, 'ticket_restored', `Restored ticket "${ticket.title}"`);
    pubsub.publish(EVENTS.TICKET_CREATED, { ticketCreated: ticket, projectId });
    this.boardEvent('ticket_restored', null, ticket);
    this.audit(null, 'RESTORE', `ticket '${ticket.title}'`, undefined, ticket.id);
    return ticket;
  }

  /** Returns false while old copies still wait to be wiped from the database file. */
  purgeTicket(projectId: string, ticketId: string, deletionId: unknown): boolean {
    this.requireWritable(projectId);
    const ticket = this.requireDeletedTicket(projectId, ticketId);
    this.requireSameDeletion(ticket.deletionId, deletionId);
    this.db.transaction(() => {
      this.redactLogs({ ticketIds: new Set([ticket.id]), titles: new Set(this.titlesOf(ticket)), projectNames: new Set() });
      this.db.purgeTicket(ticket);
    });
    this.audit(null, 'PURGE', `ticket ${ticket.id}`, undefined, ticket.id);
    return this.db.scrubIfPending();
  }

  /** Every title a ticket ever had. */
  private titlesOf(ticket: Ticket): string[] {
    const renamed = this.db.getRevisionsByTicket(ticket.id).filter((revision) => revision.field === 'title');
    return [ticket.title, ...renamed.flatMap((revision) => [revision.oldValue, revision.newValue])].filter((title) => title !== '');
  }

  /** Overwrites copies of the content in the logs; who, what and when stays. */
  private redactLogs(subject: PurgeSubject): void {
    for (const entry of this.db.getAuditRowsForPurge()) {
      const redacted = redactAudit(entry, subject);
      if (redacted !== null) this.db.overwriteAuditEntry(entry.id, redacted.path, redacted.requestBody);
    }
    for (const entry of this.db.getActivitiesForPurge()) {
      if (redactActivity(entry, subject)) this.db.overwriteActivity(entry.id, REMOVED);
    }
    for (const event of this.db.getAllBoardEvents()) {
      const redacted = redactBoardEvent(event, subject);
      if (redacted !== null) this.db.overwriteBoardEvent(redacted);
    }
  }

  private requireDeletedTicket(projectId: string, ticketId: string): DeletedTicket {
    this.requireProject(projectId);
    const ticket = this.db.getDeletedTicket(projectId, ticketId);
    if (!ticket) throw new NotFoundError('Deleted ticket not found');
    return ticket;
  }

  /** The request must mean this deletion, not an earlier one that was undone. */
  private requireSameDeletion(current: string, requested: unknown): void {
    if (requested === current) return;
    throw new ConflictError('It was restored and deleted again in the meantime. Check it once more before deleting it for good');
  }

  // -------------------------------------------------------------------------
  // Tickets
  // -------------------------------------------------------------------------

  createTicket(
    projectId: string,
    title: string,
    description?: string,
    column?: string,
    agentId?: string | null,
    group?: string | null,
    blockedReason?: string | null,
    dependsOn?: unknown,
    priority?: unknown,
    workType?: unknown,
    id?: string,
  ): Ticket {
    this.requireWritable(projectId);
    const project = this.requireProject(projectId);

    if (typeof title !== 'string' || title.trim().length === 0) {
      throw new ValidationError('Missing or invalid "title" field');
    }

    const col = column ?? columnBounds(project).first;
    this.requireValidColumn(project, col);

    if (group !== undefined && group !== null && typeof group !== 'string') {
      throw new ValidationError('Invalid "group" field');
    }
    const groupName = typeof group === 'string' && group.trim().length > 0 ? group.trim() : null;

    if (blockedReason !== undefined && blockedReason !== null && typeof blockedReason !== 'string') {
      throw new ValidationError('Invalid "blocked_reason" field');
    }
    const reason = typeof blockedReason === 'string' && blockedReason.trim().length > 0
      ? blockedReason.trim()
      : null;

    let deps: string[] = [];
    if (dependsOn !== undefined) {
      deps = this.resolveDependencies(projectId, null, dependsOn);
      this.assertDependenciesAllowColumn(project, deps, col, title.trim());
    }

    const prio = priority === undefined || priority === null
      ? DEFAULT_PRIORITY
      : this.validatePriority(priority);

    const work = workType === undefined ? null : this.validateWorkType(workType);

    const ticket = this.db.createTicket(
      projectId,
      title.trim(),
      description ?? '',
      col,
      agentId ?? null,
      groupName,
      reason,
      deps,
      prio,
      work,
      id,
    );

    this.db.logActivity(
      agentId ?? null,
      ticket.id,
      'ticket_created',
      `Created ticket "${ticket.title}"`,
    );

    pubsub.publish(EVENTS.TICKET_CREATED, {
      ticketCreated: ticket,
      projectId: ticket.projectId,
    });

    this.boardEvent('ticket_created', agentId ?? null, ticket);
    this.audit(agentId ?? null, 'CREATE', `ticket '${ticket.title}'`, `in project ${projectId}`, ticket.id);
    if (agentId !== undefined && agentId !== null) this.notifyTicketAccess(projectId, ticket.id, agentId, 'create');
    return ticket;
  }

  getTicket(projectId: string, ticketId: string, viewerAgentId?: string | null): Ticket & WithColumnInstruction {
    const project = this.requireProject(projectId);
    const ticket = this.db.getTicket(projectId, ticketId);
    if (!ticket) throw new NotFoundError('Ticket not found');
    if (isNonEmpty(viewerAgentId)) {
      this.notifyTicketAccess(projectId, ticket.id, viewerAgentId, 'read');
      this.audit(viewerAgentId, 'READ', `ticket '${ticket.title}'`, `in project ${projectId}`, ticket.id);
      this.logAndPublishActivity(viewerAgentId, projectId, ticket.id, 'ticket_read', `Read ticket "${ticket.title}"`);
    }
    return { ...ticket, ...instructionOf(project, ticket.column) };
  }

  /**
   * Search tickets across all projects by ticket ID (full UUID, short ID,
   * fragment; leading '#' ignored) or title. Empty queries return nothing.
   */
  searchTickets(query: unknown, limit: unknown = 20): TicketSearchResult[] {
    const q = typeof query === 'string' ? query.trim().replace(/^#/, '').trim() : '';
    if (q === '') return [];
    const parsed = typeof limit === 'number' ? limit : Number(limit);
    const max = Number.isInteger(parsed) && parsed > 0 ? Math.min(parsed, MAX_SEARCH_RESULTS) : 20;
    return this.db.searchTickets(q, max).map((ticket) => {
      const project = this.requireProject(ticket.projectId);
      const column = project.columns.find((c) => c.id === ticket.column);
      return { ...ticket, projectName: project.name, columnTitle: column?.title ?? ticket.column };
    });
  }

  getTicketsByProject(projectId: string, actorId?: string | null, options?: TicketListOptions): PaginatedResult<Ticket> & WithColumnInstruction {
    const project = this.requireProject(projectId);
    if (isNonEmpty(options?.column)) {
      this.requireValidColumn(project, options.column);
    }
    if (options?.work_type !== undefined) {
      this.validateWorkTypeFilter(options.work_type);
    }
    const result = this.db.getTicketsByProject(projectId, options);
    if (isNonEmpty(actorId)) {
      for (const ticket of result.data) {
        this.notifyTicketAccess(projectId, ticket.id, actorId, 'list');
      }
      const project = this.db.getProject(projectId);
      const filters = [
        isNonEmpty(options?.column) ? `column=${options.column}` : '',
        options?.work_type ? `work_type=${options.work_type}` : '',
      ].filter(Boolean);
      const filterInfo = filters.length > 0 ? ` (${filters.join(', ')})` : '';
      this.audit(actorId, 'LIST', `tickets in '${project?.name ?? projectId}'${filterInfo}`, `${result.total} total, page ${result.page}/${result.total_pages}`);
      this.logAndPublishActivity(actorId, projectId, null, 'tickets_listed', `Listed ${result.data.length} of ${result.total} tickets${filterInfo}`);
    }
    // Once per response, and only when the list shows a single column.
    return { ...result, ...(isNonEmpty(options?.column) ? instructionOf(project, options.column) : {}) };
  }

  updateTicket(
    projectId: string,
    ticketId: string,
    updates: {
      title?: string;
      description?: string;
      column?: string;
      group?: string | null;
      blockedReason?: string | null;
      dependsOn?: unknown;
      priority?: unknown;
      workType?: unknown;
    },
    actorId?: string | null,
  ): Ticket & WithColumnInstruction {
    this.requireWritable(projectId);
    const project = this.requireProject(projectId);
    const resolved = this.requireTicket(projectId, ticketId);

    if (updates.title !== undefined && (typeof updates.title !== 'string' || updates.title.trim().length === 0)) {
      throw new ValidationError('Invalid "title" field');
    }
    if (updates.description !== undefined && typeof updates.description !== 'string') {
      throw new ValidationError('Invalid "description" field');
    }
    if (updates.column !== undefined) {
      this.requireValidColumn(project, updates.column);
    }
    if ('group' in updates && updates.group !== null && typeof updates.group !== 'string') {
      throw new ValidationError('Invalid "group" field');
    }
    if ('blockedReason' in updates && updates.blockedReason !== null && typeof updates.blockedReason !== 'string') {
      throw new ValidationError('Invalid "blocked_reason" field');
    }

    const cleanUpdates: {
      title?: string;
      description?: string;
      column?: Column;
      group?: string | null;
      blockedReason?: string | null;
      dependsOn?: string[];
      priority?: Priority;
      workType?: WorkType | null;
    } = {};
    if (typeof updates.title === 'string') cleanUpdates.title = updates.title.trim();
    if (typeof updates.description === 'string') cleanUpdates.description = updates.description;
    if (typeof updates.column === 'string') cleanUpdates.column = updates.column;
    if ('blockedReason' in updates) {
      const r = typeof updates.blockedReason === 'string' ? updates.blockedReason.trim() : null;
      cleanUpdates.blockedReason = r !== null && r.length > 0 ? r : null;
    }
    if (updates.dependsOn !== undefined) {
      const deps = this.resolveDependencies(projectId, resolved.id, updates.dependsOn);
      this.assertNoDependencyCycle(projectId, resolved.id, deps);
      cleanUpdates.dependsOn = deps;
    }
    if (updates.priority !== undefined) {
      cleanUpdates.priority = this.validatePriority(updates.priority);
    }
    if ('workType' in updates) {
      cleanUpdates.workType = this.validateWorkType(updates.workType);
    }

    // Dependency gate: leaving the waiting columns requires all dependencies
    // to be finished.
    if (cleanUpdates.column !== undefined && cleanUpdates.column !== resolved.column) {
      const effectiveDeps = cleanUpdates.dependsOn ?? resolved.dependsOn;
      this.assertDependenciesAllowColumn(project, effectiveDeps, cleanUpdates.column, resolved.title);
    }

    if ('group' in updates) {
      const g = typeof updates.group === 'string' ? updates.group.trim() : null;
      cleanUpdates.group = g !== null && g.length > 0 ? g : null;

      // Moving a ticket into a group that is claimed by another agent is only
      // allowed if the ticket is unassigned or assigned to that same agent.
      if (isNonEmpty(cleanUpdates.group) && cleanUpdates.group !== resolved.group) {
        const claimer = this.findGroupClaimer(projectId, cleanUpdates.group, resolved.id);
        if (claimer && isNonEmpty(resolved.assigneeId) && resolved.assigneeId !== claimer.id) {
          throw new ConflictError(
            `Group "${cleanUpdates.group}" is claimed by agent "${claimer.name}" – ticket is assigned to a different agent`,
          );
        }
      }
    }

    const ticket = this.db.updateTicket(projectId, resolved.id, cleanUpdates, actorId ?? null);
    if (!ticket) throw new NotFoundError('Ticket not found');

    this.db.logActivity(actorId ?? null, ticket.id, 'ticket_updated', 'Updated ticket');

    pubsub.publish(EVENTS.TICKET_UPDATED, {
      ticketUpdated: ticket,
      projectId: ticket.projectId,
    });

    this.boardEvent(ticket.column !== resolved.column ? 'ticket_moved' : 'ticket_updated', actorId ?? null, ticket);
    this.audit(actorId ?? null, 'UPDATE', `ticket '${ticket.title}'`, JSON.stringify(cleanUpdates), ticket.id);
    if (actorId !== undefined && actorId !== null) this.notifyTicketAccess(projectId, ticket.id, actorId, 'update');
    return { ...ticket, ...(ticket.column !== resolved.column ? instructionOf(project, ticket.column) : {}) };
  }

  moveTicket(
    projectId: string,
    ticketId: string,
    column: string,
    actorId?: string | null,
  ): Ticket & WithColumnInstruction {
    this.requireWritable(projectId);
    const project = this.requireProject(projectId);
    const resolved = this.requireTicket(projectId, ticketId);

    this.requireValidColumn(project, column);
    if (column !== resolved.column) {
      this.assertDependenciesAllowColumn(project, resolved.dependsOn, column, resolved.title);
    }

    const ticket = this.db.moveTicket(projectId, resolved.id, column, actorId ?? null);
    if (!ticket) throw new NotFoundError('Ticket not found');

    this.db.logActivity(actorId ?? null, ticket.id, 'ticket_moved', `Moved to ${column}`);

    pubsub.publish(EVENTS.TICKET_MOVED, {
      ticketMoved: ticket,
      projectId: ticket.projectId,
    });

    this.boardEvent('ticket_moved', actorId ?? null, ticket);
    this.audit(actorId ?? null, 'MOVE', `ticket '${ticket.title}'`, `→ ${column}`, ticket.id);
    if (actorId !== undefined && actorId !== null) this.notifyTicketAccess(projectId, ticket.id, actorId, 'move');
    return { ...ticket, ...instructionOf(project, ticket.column) };
  }

  /**
   * Moves a ticket to a DIFFERENT project. The ticket keeps its id, title,
   * comments and revision history; it lands in `column` of the target project
   * (default: the target's first column).
   *
   * Rules:
   * - Dependencies never cross projects. Tickets that still depend on this one
   *   block the move (ConflictError); the ticket's own dependencies are
   *   dropped and logged as a revision.
   * - The group name travels with the ticket. If the target project has that
   *   group claimed by another agent, an assigned ticket is refused.
   */
  moveTicketToProject(
    projectId: string,
    ticketId: string,
    targetProjectId: unknown,
    column?: string,
    actorId?: string | null,
  ): Ticket & WithColumnInstruction {
    this.requireWritable(projectId);
    const source = this.requireProject(projectId);
    const resolved = this.requireTicket(projectId, ticketId);

    if (typeof targetProjectId !== 'string' || targetProjectId.trim().length === 0) {
      throw new ValidationError('Missing or invalid "target_project_id" field');
    }
    const target = this.db.getProject(targetProjectId.trim());
    if (!target) throw new NotFoundError('Target project not found');
    this.requireWritable(target.id);
    if (target.id === source.id) {
      throw new ValidationError(`Ticket is already in project "${source.name}"`);
    }

    const targetColumn = column ?? columnBounds(target).first;
    this.requireValidColumn(target, targetColumn);

    // Dependencies only ever point inside one project: tickets that depend on
    // this one would be left with a dangling gate, so they block the move.
    const dependents = this.db.getDependentTickets(resolved.id);
    if (dependents.length > 0) {
      const list = dependents.map((t) => `#${t.id.slice(0, 8)} "${t.title}"`).join(', ');
      throw new ConflictError(
        `Cannot move ticket "${resolved.title}" to project "${target.name}": ${dependents.length} ticket${dependents.length !== 1 ? 's' : ''} in "${source.name}" still depend${dependents.length === 1 ? 's' : ''} on it: ${list}. Remove those dependencies first.`,
      );
    }

    // Group claims are per project – moving into a group claimed by someone
    // else is only allowed while the ticket is unassigned.
    if (isNonEmpty(resolved.group)) {
      const claimer = this.findGroupClaimer(target.id, resolved.group, resolved.id);
      if (claimer && isNonEmpty(resolved.assigneeId) && resolved.assigneeId !== claimer.id) {
        throw new ConflictError(
          `Group "${resolved.group}" is claimed by agent "${claimer.name}" in project "${target.name}" – ticket is assigned to a different agent`,
        );
      }
    }

    const ticket = this.db.moveTicketToProject(projectId, resolved.id, target.id, targetColumn, actorId ?? null);
    if (!ticket) throw new NotFoundError('Ticket not found');

    // Both boards need to know: the source loses the ticket, the target gains it.
    this.logAndPublishActivity(
      actorId ?? null, source.id, ticket.id,
      'ticket_moved', `Moved ticket "${ticket.title}" to project "${target.name}"`,
    );
    this.logAndPublishActivity(
      actorId ?? null, target.id, ticket.id,
      'ticket_moved', `Moved ticket "${ticket.title}" here from project "${source.name}"`,
    );

    pubsub.publish(EVENTS.TICKET_DELETED, {
      ticketDeleted: resolved,
      projectId: source.id,
    });
    pubsub.publish(EVENTS.TICKET_CREATED, {
      ticketCreated: ticket,
      projectId: target.id,
    });

    this.boardEvent('ticket_transferred', actorId ?? null, ticket, target, source.name);
    this.audit(actorId ?? null, 'MOVE', `ticket '${ticket.title}'`, `project '${source.name}' → '${target.name}' (${targetColumn})`, ticket.id);
    if (actorId !== undefined && actorId !== null) this.notifyTicketAccess(target.id, ticket.id, actorId, 'move');
    return { ...ticket, ...instructionOf(target, ticket.column) };
  }

  deleteTicket(projectId: string, ticketId: string, actorId: string | null = null): void {
    this.requireWritable(projectId);
    const ticket = this.requireTicket(projectId, ticketId);
    if (actorId !== null) this.notifyTicketAccess(projectId, ticket.id, actorId, 'delete');
    const freed: (Ticket | undefined)[] = [];
    this.db.transaction(() => {
      // Dependencies in both directions end here; the revisions keep them.
      const dependents = this.db.getDependentTickets(ticket.id);
      for (const dependent of dependents) {
        const dependsOn = dependent.dependsOn.filter((id) => id !== ticket.id);
        freed.push(this.db.updateTicket(projectId, dependent.id, { dependsOn }, actorId));
      }
      if (ticket.dependsOn.length > 0) this.db.updateTicket(projectId, ticket.id, { dependsOn: [] }, actorId);
      this.db.deleteTicket(ticket.id, actorId);
    });
    // Only after the change is stored for good
    for (const ticketUpdated of freed) pubsub.publish(EVENTS.TICKET_UPDATED, { ticketUpdated, projectId });
    this.logAndPublishActivity(actorId, projectId, ticket.id, 'ticket_deleted', `Deleted ticket "${ticket.title}"`);
    pubsub.publish(EVENTS.TICKET_DELETED, {
      ticketDeleted: ticket,
      projectId,
    });
    this.boardEvent('ticket_deleted', actorId, ticket);
    this.audit(actorId, 'DELETE', `ticket '${ticket.title}'`, undefined, ticket.id);
  }

  assignTicket(
    projectId: string,
    ticketId: string,
    assigneeId: string,
    actorId?: string | null,
  ): Ticket {
    this.requireWritable(projectId);
    const resolved = this.requireTicket(projectId, ticketId);

    // Validate assignee exists
    const assignee = this.db.getAgentById(assigneeId);
    if (!assignee) throw new NotFoundError('Agent not found');
    if (assignee.deactivatedAt !== null) throw new ConflictError(`Agent "${assignee.name}" was removed and cannot take tickets`);

    // Group claim rule: assigning any ticket of a group claims the whole group.
    // A group counts as claimed while any of its tickets (outside "done") has
    // an assignee. Only that agent may take further tickets of the group.
    if (isNonEmpty(resolved.group)) {
      const claimer = this.findGroupClaimer(projectId, resolved.group, resolved.id);
      if (claimer && claimer.id !== assigneeId) {
        throw new ConflictError(
          `Group "${resolved.group}" is claimed by agent "${claimer.name}" – pick a ticket from a free group instead`,
        );
      }
    }

    const ticket = this.db.assignTicket(projectId, resolved.id, assigneeId, actorId ?? null);
    if (!ticket) throw new NotFoundError('Ticket not found');

    this.logAndPublishActivity(
      actorId ?? null, projectId, ticket.id,
      'ticket_assigned',
      isNonEmpty(ticket.group) ? `Assigned to ${assignee.name} (claims group "${ticket.group}")` : `Assigned to ${assignee.name}`,
    );

    pubsub.publish(EVENTS.TICKET_UPDATED, {
      ticketUpdated: ticket,
      projectId: ticket.projectId,
    });

    this.boardEvent('ticket_assigned', actorId ?? null, ticket, undefined, assignee.name);
    this.audit(actorId ?? null, 'ASSIGN', `ticket '${ticket.title}'`, `→ ${assignee.name}`, ticket.id);
    if (actorId !== undefined && actorId !== null) this.notifyTicketAccess(projectId, ticket.id, actorId, 'assign');
    return ticket;
  }

  unassignTicket(
    projectId: string,
    ticketId: string,
    actorId?: string | null,
  ): Ticket {
    this.requireWritable(projectId);
    const resolved = this.requireTicket(projectId, ticketId);

    const ticket = this.db.assignTicket(projectId, resolved.id, null, actorId ?? null);
    if (!ticket) throw new NotFoundError('Ticket not found');

    this.logAndPublishActivity(
      actorId ?? null, projectId, ticket.id,
      'ticket_unassigned', 'Unassigned ticket',
    );

    pubsub.publish(EVENTS.TICKET_UPDATED, {
      ticketUpdated: ticket,
      projectId: ticket.projectId,
    });

    this.boardEvent('ticket_unassigned', actorId ?? null, ticket);
    this.audit(actorId ?? null, 'UNASSIGN', `ticket '${ticket.title}'`, undefined, ticket.id);
    if (actorId !== undefined && actorId !== null) this.notifyTicketAccess(projectId, ticket.id, actorId, 'unassign');
    return ticket;
  }

  closeTicket(projectId: string, ticketId: string, actorId: string | null = null): Ticket {
    this.requireWritable(projectId);
    const project = this.requireProject(projectId);
    const resolved = this.requireTicket(projectId, ticketId);
    const doneColumn = columnBounds(project).last;

    if (doneColumn !== resolved.column) {
      this.assertDependenciesAllowColumn(project, resolved.dependsOn, doneColumn, resolved.title);
    }

    const ticket = this.db.moveTicket(projectId, resolved.id, doneColumn, actorId);
    if (!ticket) throw new NotFoundError('Ticket not found');

    this.boardEvent('ticket_moved', actorId, ticket);
    this.db.logActivity(actorId, ticket.id, 'ticket_moved', actorId === null ? `Human closed \u2192 ${doneColumn}` : `Moved to ${doneColumn}`);

    pubsub.publish(EVENTS.TICKET_MOVED, {
      ticketMoved: ticket,
      projectId: ticket.projectId,
    });

    return ticket;
  }

  openTicket(projectId: string, ticketId: string, actorId: string | null = null): Ticket {
    this.requireWritable(projectId);
    const project = this.requireProject(projectId);
    const resolved = this.requireTicket(projectId, ticketId);
    const column = reopenColumn(idsOf(project), this.unfinishedDependencies(project, resolved.dependsOn).length > 0);

    const ticket = this.db.moveTicket(projectId, resolved.id, column, actorId);
    if (!ticket) throw new NotFoundError('Ticket not found');

    this.boardEvent('ticket_moved', actorId, ticket);
    this.db.logActivity(actorId, ticket.id, 'ticket_moved', actorId === null ? `Human reopened \u2192 ${column}` : `Moved to ${column}`);

    pubsub.publish(EVENTS.TICKET_MOVED, {
      ticketMoved: ticket,
      projectId: ticket.projectId,
    });

    return ticket;
  }

  // -------------------------------------------------------------------------
  // Comments
  // -------------------------------------------------------------------------

  createComment(
    projectId: string,
    ticketId: string,
    agentId: string,
    body: string,
    id?: string,
  ): Comment {
    this.requireWritable(projectId);
    const resolved = this.requireTicket(projectId, ticketId);

    if (typeof body !== 'string' || body.trim().length === 0) {
      throw new ValidationError('Missing or invalid "body" field');
    }

    const comment = this.db.createComment(resolved.id, agentId, body.trim(), id);

    const activity = this.db.logActivity(
      agentId,
      resolved.id,
      'comment_added',
      `Comment: ${body.trim()}`,
    );

    pubsub.publish(EVENTS.ACTIVITY_ADDED, {
      activityAdded: activity,
      projectId,
    });

    pubsub.publish(EVENTS.COMMENT_ADDED, {
      commentAdded: comment,
      projectId,
    });

    this.boardEvent('comment_added', agentId, resolved);
    this.audit(agentId, 'COMMENT', `ticket '${resolved.id}'`, body.trim(), resolved.id);
    this.notifyTicketAccess(projectId, resolved.id, agentId, 'comment');
    return comment;
  }

  getCommentsByTicket(projectId: string, ticketId: string, viewerAgentId?: string | null): Comment[] {
    const resolved = this.requireTicket(projectId, ticketId);
    if (isNonEmpty(viewerAgentId)) {
      this.notifyTicketAccess(projectId, resolved.id, viewerAgentId, 'read');
      this.audit(viewerAgentId, 'READ', `comments on ticket '${resolved.id}'`, undefined, resolved.id);
      this.logAndPublishActivity(viewerAgentId, projectId, resolved.id, 'comments_read', 'Read comments');
    }
    return this.db.getCommentsByTicket(resolved.id);
  }

  // -------------------------------------------------------------------------
  // Revisions
  // -------------------------------------------------------------------------

  getRevisionsByTicket(projectId: string, ticketId: string, viewerAgentId?: string | null): TicketRevision[] {
    const resolved = this.requireTicket(projectId, ticketId);
    if (isNonEmpty(viewerAgentId)) {
      this.notifyTicketAccess(projectId, resolved.id, viewerAgentId, 'read');
      this.audit(viewerAgentId, 'READ', `history of ticket '${resolved.id}'`, undefined, resolved.id);
      this.logAndPublishActivity(viewerAgentId, projectId, resolved.id, 'history_read', 'Read ticket history');
    }
    return this.db.getRevisionsByTicket(resolved.id);
  }

  // -------------------------------------------------------------------------
  // Activity
  // -------------------------------------------------------------------------

  getActivitiesByProject(projectId: string): Activity[] {
    this.requireProject(projectId);
    return this.db.getActivitiesByProject(projectId);
  }

  // -------------------------------------------------------------------------
  // Audit (read-only queries – actual logging stays in HTTP middleware)
  // -------------------------------------------------------------------------

  /** The newest 100 events before this number, the newest first. */
  getBoardEvents(before = Number.MAX_SAFE_INTEGER): BoardEvent[] {
    if (!Number.isSafeInteger(before) || before < 1) throw new ValidationError('Invalid event cursor');
    return this.db.getBoardEvents(before);
  }

  getAllAuditEntries(limit?: number): AuditEntry[] {
    return this.db.getAllAuditEntries(limit);
  }

  getAuditEntriesByAgent(agentId: string, limit?: number): AuditEntry[] {
    return this.db.getAuditEntriesByAgent(agentId, limit);
  }

  // -------------------------------------------------------------------------
  // Batch execution
  //
  // Executes many board operations in one call (one round-trip for agents).
  // Operations run sequentially in array order; each result is reported
  // individually – a failed operation does NOT roll back the others, so the
  // caller can see exactly which operations succeeded.
  // -------------------------------------------------------------------------

  executeBatch(operations: unknown, actorId?: string | null): BatchOperationResult[] {
    const ops = this.validateBatchInput(operations);

    const lastShown = new Map<string, string>();
    const results: BatchOperationResult[] = ops.map((operation) => {
      const { op, args } = operation;
      try {
        const done = this.operations.execute(operation, actorId ?? null);
        return done.ok ? { ...done, result: withoutShownInstruction(done.result, args, lastShown) } : done;
      } catch (e) {
        return { op, ok: false, error: e instanceof Error ? e.message : 'Failed' };
      }
    });

    const failed = results.filter((r) => !r.ok).length;
    this.audit(
      actorId ?? null,
      'BATCH',
      `${ops.length} operation${ops.length !== 1 ? 's' : ''}`,
      `${ops.length - failed} ok, ${failed} failed: ${ops.map((o) => o.op).join(', ')}`,
    );
    return results;
  }

  /** Validates the batch envelope. Throws ValidationError before anything runs. */
  private validateBatchInput(operations: unknown): BatchOperation[] {
    if (!Array.isArray(operations) || operations.length === 0 || operations.length > MAX_BATCH_OPS) {
      throw new ValidationError(
        `"operations" must be an array of 1-${MAX_BATCH_OPS} entries like {"op": "update_ticket", "args": {...}}`,
      );
    }
    const checked = operations.map((entry, i): BatchOperation => {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
        throw new ValidationError(`Operation #${i} must be an object with "op" and "args"`);
      }
      const { op, args, operation_id, object_id, data_set } = entry as { op?: unknown; args?: unknown; operation_id?: string; object_id?: string; data_set?: string };
      if (typeof op !== 'string' || !(BATCH_OPS as readonly string[]).includes(op)) {
        throw new ValidationError(
          `Operation #${i} has unknown "op" "${String(op)}". Supported operations: ${BATCH_OPS.join(', ')}`,
        );
      }
      if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args))) {
        throw new ValidationError(`Operation #${i} ("${op}"): "args" must be an object`);
      }
      return { op: op as BatchOp, args: (args ?? {}) as Record<string, unknown>, ...(operation_id === undefined ? {} : { operationId: operation_id }), ...(object_id === undefined ? {} : { objectId: object_id }), ...(data_set === undefined ? {} : { dataSet: data_set }) };
    });
    checkOperationIds(checked);
    return checked;
  }

  /** Routes one batch operation to the matching service method (snake_case args, like MCP/REST). */
  private dispatchBatchOp(op: BatchOp, args: Record<string, unknown>, actorId: string | null, objectId?: string): unknown {
    // Ids arrive as untyped JSON; anything non-string is stringified as-is and
    // then simply fails the lookup.
    // eslint-disable-next-line @typescript-eslint/no-base-to-string
    const str = (key: string): string => String(args[key] ?? '');
    const optStr = (key: string): string | undefined =>
      typeof args[key] === 'string' ? args[key] : undefined;

    switch (op) {
      case 'list_projects':
        return this.getAllProjects(actorId);
      case 'get_project':
        return this.getProject(str('project_id'), actorId);
      case 'create_project':
        return this.createProject(args['name'] as string, optStr('description'), actorId, args['columns'], objectId);
      case 'update_project': {
        const updates: { name?: string; description?: string; columns?: unknown } = {};
        if (args['name'] !== undefined) updates.name = args['name'] as string;
        if (args['description'] !== undefined) updates.description = args['description'] as string;
        if (args['columns'] !== undefined) updates.columns = args['columns'];
        return this.updateProject(str('project_id'), updates, actorId);
      }
      case 'delete_project':
        this.deleteProject(str('project_id'), actorId);
        return { deleted: true };
      case 'list_tickets':
        return this.getTicketsByProject(str('project_id'), actorId, {
          column: optStr('column'),
          work_type: optStr('work_type') as WorkTypeFilter | undefined,
          page: args['page'] as number | undefined,
          per_page: args['per_page'] as number | undefined,
        });
      case 'get_ticket':
        return this.getTicket(str('project_id'), str('ticket_id'), actorId);
      case 'create_ticket':
        return this.createTicket(
          str('project_id'),
          args['title'] as string,
          optStr('description'),
          optStr('column'),
          actorId,
          args['group'] as string | null | undefined,
          args['blocked_reason'] as string | null | undefined,
          args['depends_on'],
          args['priority'],
          args['work_type'],
          objectId,
        );
      case 'update_ticket': {
        const updates: {
          title?: string; description?: string; column?: string; group?: string | null;
          blockedReason?: string | null; dependsOn?: unknown; priority?: unknown;
          workType?: unknown;
        } = {};
        if (args['title'] !== undefined) updates.title = args['title'] as string;
        if (args['description'] !== undefined) updates.description = args['description'] as string;
        if (args['column'] !== undefined) updates.column = args['column'] as string;
        if (args['group'] !== undefined) updates.group = args['group'] as string | null;
        if (args['blocked_reason'] !== undefined) updates.blockedReason = args['blocked_reason'] as string | null;
        if (args['depends_on'] !== undefined) updates.dependsOn = args['depends_on'];
        if (args['priority'] !== undefined) updates.priority = args['priority'];
        if (args['work_type'] !== undefined) updates.workType = args['work_type'];
        return this.updateTicket(str('project_id'), str('ticket_id'), updates, actorId);
      }
      case 'move_ticket':
        return this.moveTicket(str('project_id'), str('ticket_id'), args['column'] as string, actorId);
      case 'move_ticket_to_project':
        return this.moveTicketToProject(str('project_id'), str('ticket_id'), args['target_project_id'], optStr('column'), actorId);
      case 'assign_ticket': {
        const assigneeId = args['assignee_id'];
        if (typeof assigneeId === 'string' && assigneeId.length > 0) {
          return this.assignTicket(str('project_id'), str('ticket_id'), assigneeId, actorId);
        }
        return this.unassignTicket(str('project_id'), str('ticket_id'), actorId);
      }
      case 'delete_ticket':
        this.deleteTicket(str('project_id'), str('ticket_id'), actorId);
        return { deleted: true };
      case 'add_comment':
        return this.createComment(str('project_id'), str('ticket_id'), actorId as string, args['body'] as string, objectId);
      case 'get_comments':
        return this.getCommentsByTicket(str('project_id'), str('ticket_id'), actorId);
      case 'get_ticket_history':
        return this.getRevisionsByTicket(str('project_id'), str('ticket_id'), actorId);
      case 'list_agents':
        return this.getActiveAgents(actorId);
      case 'save_html_draft':
        if (actorId === null || actorId === '') throw new ValidationError('Agent identity required');
        return this.htmlDrafts.save(str('project_id'), str('ticket_id'), str('title'), str('html'), actorId, optStr('draft_id'), args['expected_version'] as number | undefined);
      case 'list_html_drafts':
        return this.htmlDrafts.list(str('project_id'), str('ticket_id'));
      case 'get_html_draft':
        return this.htmlDrafts.get(str('project_id'), str('ticket_id'), str('draft_id'), args['version'] as number);
      case 'add_draft_screenshot':
        if (actorId === null || actorId === '') throw new ValidationError('Agent identity required');
        return this.htmlDrafts.screenshot(str('project_id'), str('ticket_id'), str('draft_id'), args['version'] as number, args as unknown as ScreenshotInput, actorId);
      case 'review_html_draft':
        if (actorId === null || actorId === '') throw new ValidationError('Agent identity required');
        return this.htmlDrafts.review(str('project_id'), str('ticket_id'), str('draft_id'), args['version'] as number, str('status'), str('findings'), args['screenshot_ids'] as string[], args['visually_inspected'] as boolean, actorId);
      case 'save_process_diagram':
        if (actorId === null || actorId === '') throw new ValidationError('Agent identity required');
        return this.processDiagrams.save(str('project_id'), str('ticket_id'), args['title'], args, actorId, optStr('diagram_id'), args['expected_version'] as number | undefined);
      case 'list_process_diagrams':
        return this.processDiagrams.list(str('project_id'), str('ticket_id'));
      case 'delete_process_diagram':
        return this.processDiagrams.remove(str('project_id'), str('ticket_id'), str('diagram_id'), actorId, args['expected_version'] as number | undefined);
      case 'get_process_diagram':
        return this.processDiagrams.get(str('project_id'), str('ticket_id'), str('diagram_id'), args['version'] as number);
    }
  }

  // -------------------------------------------------------------------------
  // Activity helper: log + publish in one call
  // -------------------------------------------------------------------------

  private logAndPublishActivity(
    agentId: string | null,
    projectId: string,
    ticketId: string | null,
    action: ActivityAction,
    details: string,
  ): void {
    const activity = this.db.logActivity(agentId, ticketId, action, details, projectId);
    pubsub.publish(EVENTS.ACTIVITY_ADDED, { activityAdded: activity, projectId });
  }

  // -------------------------------------------------------------------------
  // Ticket access notifications (fire-and-forget, for the frontend pulse)
  // -------------------------------------------------------------------------

  notifyTicketAccess(projectId: string, ticketId: string, agentId: string, action: string): void {
    const agent = this.db.getAgentById(agentId);
    if (!agent) return;
    pubsub.publish(EVENTS.TICKET_ACCESSED, {
      ticketAccessed: { ticketId, projectId, agentId, agentName: agent.name, action },
      projectId,
    });

    // Keep the original read-only event working for existing GraphQL clients.
    if (action === 'read') {
      pubsub.publish(EVENTS.TICKET_VIEWED, {
        ticketViewed: { ticketId, projectId, agentId, agentName: agent.name },
        projectId,
      });
    }
  }

  notifyTicketView(projectId: string, ticketId: string, agentId: string): void {
    this.notifyTicketAccess(projectId, ticketId, agentId, 'read');
  }

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  private requireProject(projectId: string): Project {
    const project = this.db.getProject(projectId);
    if (!project) throw new NotFoundError('Project not found');
    return project;
  }

  private requireTicket(projectId: string, ticketId: string): Ticket {
    const ticket = this.db.getTicket(projectId, ticketId);
    if (!ticket) throw new NotFoundError('Ticket not found');
    return ticket;
  }

  /**
   * Returns the agent currently claiming a group, or null if the group is free.
   * A group is claimed while any of its tickets outside the last (finished)
   * column has an assignee. The ticket being operated on (excludeTicketId) is
   * ignored so re-assigning it does not conflict with itself.
   */
  private findGroupClaimer(
    projectId: string,
    group: string,
    excludeTicketId?: string,
  ): AgentPublic | null {
    const project = this.db.getProject(projectId);
    const doneColumn = project ? columnBounds(project).last : 'done';
    const groupTickets = this.db.getTicketsByGroup(projectId, group);
    for (const t of groupTickets) {
      if (t.id === excludeTicketId) continue;
      if (t.column === doneColumn) continue;
      if (isNonEmpty(t.assigneeId)) {
        return this.db.getAgentById(t.assigneeId) ?? null;
      }
    }
    return null;
  }

  // -------------------------------------------------------------------------
  // Column configuration & dependency helpers
  // -------------------------------------------------------------------------

  /** Throws unless the value is one of the known priority levels. */
  private validatePriority(value: unknown): Priority {
    if (typeof value !== 'string' || !(PRIORITIES as readonly string[]).includes(value)) {
      throw new ValidationError(
        `Invalid "priority" value "${String(value)}". Valid priorities: ${PRIORITIES.join(', ')}`,
      );
    }
    return value as Priority;
  }

  /**
   * Normalises a work type: null / '' clear the classification, anything else
   * must be a known work type.
   */
  private validateWorkType(value: unknown): WorkType | null {
    if (value === null) return null;
    if (typeof value === 'string' && value.trim().length === 0) return null;
    if (typeof value !== 'string' || !(WORK_TYPES as readonly string[]).includes(value)) {
      throw new ValidationError(
        // Echo whatever invalid value was sent (may be any JSON value).
        // eslint-disable-next-line @typescript-eslint/no-base-to-string
        `Invalid "work_type" value "${String(value)}". Valid work types: ${WORK_TYPES.join(', ')} (or empty to clear)`,
      );
    }
    return value as WorkType;
  }

  /** Throws unless the value is a usable work_type list filter. */
  private validateWorkTypeFilter(value: unknown): WorkTypeFilter {
    if (typeof value !== 'string' || !(WORK_TYPE_FILTERS as readonly string[]).includes(value)) {
      throw new ValidationError(
        `Invalid "work_type" filter "${String(value)}". Valid filters: ${WORK_TYPE_FILTERS.join(', ')}`,
      );
    }
    return value as WorkTypeFilter;
  }

  /** Throws unless columnId exists in the project's configured columns. */
  private requireValidColumn(project: Project, columnId: string): void {
    if (typeof columnId !== 'string' || !project.columns.some((c) => c.id === columnId)) {
      const valid = project.columns.map((c) => c.id).join(', ');
      throw new ValidationError(
        `Invalid column "${columnId}" for project "${project.name}". Valid columns: ${valid}`,
      );
    }
  }

  /**
   * Validates a raw columns config (array of {id, title}).
   * Rules: 2-${MAX_COLUMNS} columns, ids are lowercase slugs, unique.
   * Convention: first column = inbox for new tickets, last = finished.
   */
  private validateColumnsInput(value: unknown, existing: ColumnDef[] = []): ColumnDef[] {
    if (!Array.isArray(value) || value.length < 2 || value.length > MAX_COLUMNS) {
      throw new ValidationError(`"columns" must be an array of 2-${MAX_COLUMNS} entries like {"id": "in_progress", "title": "In Progress"}`);
    }
    const result: ColumnDef[] = [];
    const seen = new Set<string>();
    for (const entry of value) {
      if (typeof entry !== 'object' || entry === null) {
        throw new ValidationError('Each column must be an object with "id" and "title"');
      }
      const { id, title, instruction } = entry as { id?: unknown; title?: unknown; instruction?: unknown };
      if (typeof id !== 'string' || !COLUMN_ID_RE.test(id)) {
        throw new ValidationError(`Invalid column id "${String(id)}" – use a lowercase slug (a-z, 0-9, _, -), max 32 chars`);
      }
      if (typeof title !== 'string' || title.trim().length === 0 || title.trim().length > 50) {
        throw new ValidationError(`Invalid title for column "${id}" – must be 1-50 characters`);
      }
      if (seen.has(id)) {
        throw new ValidationError(`Duplicate column id "${id}"`);
      }
      seen.add(id);
      const text = instruction === undefined
        ? existing.find((c) => c.id === id)?.instruction
        : this.validateColumnInstruction(id, instruction);
      result.push({ id, title: title.trim(), ...(isNonEmpty(text) ? { instruction: text } : {}) });
    }
    return result;
  }

  private validateColumnInstruction(columnId: string, value: unknown): string {
    if (typeof value !== 'string' || value.trim().length > MAX_COLUMN_INSTRUCTION) {
      throw new ValidationError(`Invalid instruction for column "${columnId}" – must be text of at most ${MAX_COLUMN_INSTRUCTION} characters`);
    }
    return value.trim();
  }

  /**
   * Validates and resolves a raw depends_on value to full ticket ids.
   * Every dependency must be an existing ticket of the same project;
   * self-dependencies are rejected; duplicates are removed.
   */
  private resolveDependencies(projectId: string, ticketId: string | null, value: unknown): string[] {
    if (!Array.isArray(value)) {
      throw new ValidationError('"depends_on" must be an array of ticket ids');
    }
    const resolved: string[] = [];
    for (const entry of value) {
      if (typeof entry !== 'string' || entry.trim().length === 0) {
        throw new ValidationError('"depends_on" must contain only non-empty ticket id strings');
      }
      const dep = this.db.getTicket(projectId, entry.trim());
      if (!dep) {
        throw new NotFoundError(`Dependency ticket "${entry}" not found in this project`);
      }
      if (isNonEmpty(ticketId) && dep.id === ticketId) {
        throw new ValidationError('A ticket cannot depend on itself');
      }
      if (!resolved.includes(dep.id)) resolved.push(dep.id);
    }
    return resolved;
  }

  /**
   * Rejects dependency chains that loop back to the ticket being updated
   * (A→B→A would deadlock both tickets in the first column forever).
   */
  private assertNoDependencyCycle(projectId: string, ticketId: string, newDeps: string[]): void {
    const visited = new Set<string>();
    const stack = [...newDeps];
    for (let currentId = stack.pop(); currentId !== undefined; currentId = stack.pop()) {
      if (currentId === ticketId) {
        throw new ValidationError('Dependency cycle detected – a ticket cannot (transitively) depend on itself');
      }
      if (visited.has(currentId)) continue;
      visited.add(currentId);
      const current = this.db.getTicket(projectId, currentId);
      if (current) stack.push(...current.dependsOn);
    }
  }

  private unfinishedDependencies(project: Project, dependsOn: string[]): Ticket[] {
    const doneColumn = columnBounds(project).last;
    return dependsOn
      .map((id) => this.db.getTicket(project.id, id))
      .filter((t): t is Ticket => t !== undefined && t.column !== doneColumn);
  }

  /**
   * Dependency gate: a ticket with unfinished dependencies may only live in the
   * waiting columns of its board (see waitingColumns). Any other move is refused
   * with an explanation of exactly which tickets are still open and where they are.
   */
  private assertDependenciesAllowColumn(
    project: Project,
    dependsOn: string[],
    targetColumn: string,
    ticketTitle: string,
  ): void {
    if (dependsOn.length === 0) return;
    const doneColumn = columnBounds(project).last;
    const waiting = waitingColumns(idsOf(project));
    if (waiting.includes(targetColumn)) return;

    const open = this.unfinishedDependencies(project, dependsOn);
    if (open.length === 0) return;

    const list = open
      .map((t) => `#${t.id.slice(0, 8)} "${t.title}" (in ${t.column})`)
      .join(', ');
    throw new ConflictError(
      `Cannot move ticket "${ticketTitle}" to "${targetColumn}": it depends on ${open.length} unfinished ticket${open.length !== 1 ? 's' : ''}: ${list}. ` +
      `Finish those first (move them to "${doneColumn}"), or remove the dependency, or leave this ticket in ${waiting.map((c) => `"${c}"`).join(' or ')}.`,
    );
  }
}
