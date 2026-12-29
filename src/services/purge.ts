// ---------------------------------------------------------------------------
// Finds copies of permanently deleted content in the logs.
//
// Who did what and when stays, the content goes. Older entries name a ticket
// only by its title: if such an entry could mean the deleted ticket, its
// content is removed even when another ticket has the same title.
// ---------------------------------------------------------------------------

import type { Activity, AuditEntry, BoardEvent } from '../types.js';

export const REMOVED = '[removed]';

export interface PurgeSubject {
  ticketIds: ReadonlySet<string>;
  /** Every title these tickets ever had. */
  titles: ReadonlySet<string>;
  /** Set when a whole project is removed. */
  projectId?: string;
  /** Every name that project ever had. */
  projectNames: ReadonlySet<string>;
}

/** True if a reference as sent by a client (full id, short id, "#id") may mean one of the tickets. */
function mayReference(reference: string, ticketIds: ReadonlySet<string>): boolean {
  const id = reference.trim().replace(/^#/, '').toLowerCase();
  return id !== '' && [...ticketIds].some((ticketId) => ticketId.startsWith(id));
}

function decode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** Looks for the subject anywhere in a request body, also inside batch operations. */
function bodyConcerns(value: unknown, subject: PurgeSubject, key = ''): boolean {
  if (typeof value === 'string') {
    if (key === 'title') return subject.titles.has(value.trim());
    if (key === 'name') return subject.projectNames.has(value.trim());
    if (key === 'project_id' || key === 'target_project_id') return value.trim() === subject.projectId;
    if (key === 'ticket_id' || key === 'depends_on') return mayReference(value, subject.ticketIds);
    return false;
  }
  if (Array.isArray(value)) return value.some((entry) => bodyConcerns(entry, subject, key));
  if (typeof value !== 'object' || value === null) return false;
  return Object.entries(value).some(([name, entry]) => bodyConcerns(entry, subject, name));
}

/** The only places where the board itself writes project names; anything else is somebody's text. */
function namesProject({ method, path, requestBody }: AuditEntry, names: ReadonlySet<string>): boolean {
  return [...names].some((name) => path === `project '${name}'` || path.startsWith(`tickets in '${name}'`)
    || (method === 'MOVE' && (requestBody.startsWith(`project '${name}' → '`) || (requestBody.startsWith("project '") && requestBody.includes(`' → '${name}' (`)))));
}

/** Older entries quote the title: ticket 'Title'. */
function quotes(text: string, names: ReadonlySet<string>): boolean {
  return [...names].some((name) => text.includes(`'${name}'`));
}

/** Returns the entry's new path and body, or null if it can stay as it is. */
export function redactAudit(entry: AuditEntry, subject: PurgeSubject): { path: string; requestBody: string } | null {
  // The recorded id is certain: another ticket keeps its entries, whatever they quote.
  const own = entry.ticketId !== null && subject.ticketIds.has(entry.ticketId);
  const other = entry.ticketId !== null && !own;
  if (entry.path.startsWith('/api/')) {
    const [route = '', query] = entry.path.split('?', 2);
    // A search query may contain any part of the content.
    if (route.startsWith('/api/search') && query !== undefined) return { path: route, requestBody: '' };
    const ticketRef = /\/(?:tickets|trash)\/([^/]+)/.exec(route)?.[1];
    const projectRef = /^\/api\/projects\/([^/]+)/.exec(route)?.[1];
    if (other) return null;
    let concerned = own || (ticketRef !== undefined && mayReference(decode(ticketRef), subject.ticketIds))
      || (projectRef !== undefined && decode(projectRef) === subject.projectId);
    if (!concerned && entry.requestBody !== '') {
      try {
        concerned = bodyConcerns(JSON.parse(entry.requestBody), subject);
      } catch {
        concerned = true;
      }
    }
    return concerned && entry.requestBody !== '' ? { path: route, requestBody: REMOVED } : null;
  }

  const text = `${entry.path}\n${entry.requestBody}`;
  const concerned = own
    || namesProject(entry, subject.projectNames)
    || (!other && ([...subject.ticketIds].some((id) => text.includes(id))
      || (subject.projectId !== undefined && text.includes(subject.projectId))
      || quotes(entry.path, subject.titles)));
  if (!concerned) return null;
  const kind = /^\w+/.exec(entry.path)?.[0] ?? 'entry';
  const path = entry.ticketId !== null ? `${kind} ${entry.ticketId}` : `${kind} ${REMOVED}`;
  return { path, requestBody: entry.requestBody === '' ? '' : REMOVED };
}

export function redactActivity(entry: Activity, subject: PurgeSubject): boolean {
  return (entry.ticketId !== null && subject.ticketIds.has(entry.ticketId))
    || [...subject.projectNames].some((name) => entry.details === `Read project '${name}'`
      || (entry.action === 'ticket_moved' && (entry.details.endsWith(` to project "${name}"`) || entry.details.endsWith(` here from project "${name}"`))));
}

export function redactBoardEvent(event: BoardEvent, subject: PurgeSubject): BoardEvent | null {
  if (event.projectId !== null && event.projectId === subject.projectId) {
    return { ...event, projectName: '', ticketTitle: '', detail: '' };
  }
  if (event.ticketId !== null && subject.ticketIds.has(event.ticketId)) {
    return { ...event, ticketTitle: '', detail: '' };
  }
  // A ticket moved elsewhere names the project it came from.
  return subject.projectNames.has(event.detail) ? { ...event, detail: '' } : null;
}
