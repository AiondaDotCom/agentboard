import type { AgentboardDB } from '../db/database.js';
import type { SourceDiagram, SourceDraft, SourceTicket, TakeoverSource } from '../e2e/takeover-source.js';
import type { DeletedTicket, Project, Ticket } from '../types.js';
import { ConflictError, NotFoundError } from './errors.js';

/** Which encrypted project takes over a readable one, and how far that is. */
export type TakenOver = NonNullable<Project['takenOver']>;

/** The readable project is locked, during the takeover and afterwards as an archive. */
export class WriteProtectedError extends ConflictError {
  override readonly code = 'write_protected';

  constructor({ projectId, status, candidates }: TakenOver) {
    super(candidates !== undefined
      ? `This project was released to several encrypted projects: ${candidates.join(', ')}. It stays read-only until the owner has chosen one of them`
      : status === 'released'
      ? `This project is a read-only archive. Work continues in the encrypted project ${projectId}, which needs agentboard-client`
      : `This project is being taken over into the encrypted project ${projectId}. Nothing can be changed until the owner releases or rejects the takeover`);
  }
}

/** Characters of one answer. A single ticket can be larger. */
const PAGE_SIZE = 4 * 1024 * 1024;

/** Of each draft or diagram the newest version, the oldest of them first. */
function latest<T extends { readonly id: string; readonly version: number; readonly createdAt: string }>(versions: readonly T[]): T[] {
  const newest = new Map<string, T>();
  for (const each of versions) if (each.version > (newest.get(each.id)?.version ?? 0)) newest.set(each.id, each);
  return [...newest.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

const sourceDraft = (db: AgentboardDB, { id, version, title, agentId, createdAt, review, approvedAt }: Omit<SourceDraft, 'screenshots'>): SourceDraft =>
  ({ id, version, title, agentId, createdAt, review, approvedAt, screenshots: db.getDraftScreenshots(id, version) });
const sourceDiagram = ({ id, version, title, agentId, createdAt, lanes, nodes, flows }: SourceDiagram): SourceDiagram => ({ id, version, title, agentId, createdAt, lanes, nodes, flows });

const draftsOf = (db: AgentboardDB, ticketId: string): SourceDraft[] => latest(db.listHtmlDrafts(ticketId)).map((draft) => sourceDraft(db, draft));
const diagramsOf = (db: AgentboardDB, ticketId: string): SourceDiagram[] => latest(db.listProcessDiagrams(ticketId)).map(sourceDiagram);

/** One version of a draft or process diagram, as `readSource` shows the newest one. */
export function readSourceVersion(db: AgentboardDB, projectId: string, id: string, version: number): Pick<SourceTicket, 'drafts' | 'diagrams'> {
  const [draft, diagram] = [db.getHtmlDraft(id, version), db.getProcessDiagram(id, version)];
  const ticketId = (draft ?? diagram)?.ticketId;
  if (ticketId === undefined || (db.getTicket(projectId, ticketId) ?? db.getDeletedTicket(projectId, ticketId)) === undefined) throw new NotFoundError('Version not found');
  return { drafts: draft === undefined ? [] : [sourceDraft(db, draft)], diagrams: diagram === undefined ? [] : [sourceDiagram(diagram)] };
}

/** HTML of a draft, or one of its screenshots. Also of deleted tickets, because those are taken over as well. */
export function readSourceFile(db: AgentboardDB, projectId: string, draftId: string, version: number, screenshotId?: string): { html: string } | { png_base64: string } {
  const draft = db.getHtmlDraft(draftId, version);
  if (draft === undefined || (db.getTicket(projectId, draft.ticketId) ?? db.getDeletedTicket(projectId, draft.ticketId)) === undefined) throw new NotFoundError('Draft version not found');
  if (screenshotId === undefined) return { html: draft.html };
  const png = db.getDraftScreenshotPng(draftId, version, screenshotId);
  if (png === undefined) throw new NotFoundError('Screenshot not found');
  return { png_base64: png.toString('base64') };
}

/** Tickets from number `from` on, as many as fit into one answer. */
export function readSource(db: AgentboardDB, project: Project, takenOverBy: string | null, from: number): TakeoverSource & { next: number | null } {
  const live = db.getTicketsByProject(project.id, { per_page: Number.MAX_SAFE_INTEGER }).data;
  const all: (Ticket | DeletedTicket)[] = [...live, ...db.getDeletedTickets(project.id)];
  const tickets: SourceTicket[] = [];
  let size = 0;
  for (const ticket of all.slice(from)) {
    const { id, title, description, blockedReason, column, priority, workType, group, assigneeId, agentId, dependsOn, createdAt, updatedAt } = ticket;
    const read: SourceTicket = {
      id, title, description, blockedReason, column, priority, workType, group, assigneeId, agentId, dependsOn, createdAt, updatedAt,
      revisions: db.getRevisionsByTicket(id).map(({ agentId: by, field, oldValue, newValue, timestamp }) => ({ agentId: by, field, oldValue, newValue, createdAt: timestamp })),
      comments: db.getCommentsByTicket(id).map((comment) => ({ id: comment.id, agentId: comment.agentId, body: comment.body, createdAt: comment.createdAt })),
      drafts: draftsOf(db, id), diagrams: diagramsOf(db, id),
      deletion: 'deletionId' in ticket ? { time: ticket.deletedAt, agentId: ticket.deletedBy, ...db.getEndedDependencies(id, ticket.deletionId) } : null,
    };
    size += JSON.stringify(read).length;
    if (tickets.length > 0 && size > PAGE_SIZE) break;
    tickets.push(read);
  }
  const { id, name, description, columns } = project;
  const next = from + tickets.length;
  return {
    project: { id, name, description, columns }, takenOverBy, tickets, next: next < all.length ? next : null,
    agents: db.getAllAgents().map((agent) => ({ id: agent.id, name: agent.name })),
  };
}
