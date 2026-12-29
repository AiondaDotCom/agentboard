import { isAttachment } from '../../src/e2e/attachments.js';
import { instructionField, ticketIdOf, titleField, type BoardComment, type BoardTicket, type Revision } from '../../src/e2e/board.js';
import type { ChainEntry } from '../../src/e2e/chain.js';
import type { Encodable } from '../../src/e2e/encoding.js';
import type { Envelope } from '../../src/e2e/envelope.js';
import type { Activity, ActivityAction, ColumnDef, Comment, DeletedTicket, Priority, Project as ProjectView, Ticket, TicketRevision, WithColumnInstruction, WorkType } from '../../src/types.js';
import { attachmentDetail } from './attachment-view.js';
import type { Project } from './project.js';
import { describeOrigin, historyOf, originOfComment, originOfTicket } from './take-over-plan.js';

/** Turns the decrypted board into the same shapes as the REST API of plain projects. */

export const iso = (time: number): string => new Date(time).toISOString();

export function agentOf(project: Project, author: string): string | null {
  const found = project.state.authors.get(author);
  // What was written on a computer of the owner is from the owner
  return found?.computer === true ? null : found?.agentId ?? null;
}

/** Without an instruction, the field is left out as on the server. */
export function columnView(id: string, text: (field: string) => string): ColumnDef {
  const instruction = text(instructionField(id));
  return { id, title: text(titleField(id)), ...(instruction === '' ? {} : { instruction }) };
}

/** What an agent is told to do in this column, as a field of an answer. */
export function instructionAt(project: Project, column: string): WithColumnInstruction {
  const instruction = project.text(project.state.sealed[instructionField(column)], 'project', project.id, instructionField(column));
  return instruction === '' ? {} : { columnInstruction: instruction };
}

/** `takenFrom`: the readable project this one was made from. */
export function projectView(project: Project): ProjectView & { readonly takenFrom?: { readonly projectId: string; readonly status: string; readonly sourceDeleted: boolean } } {
  const { sealed, columns, createdAt, takeover } = project.state;
  const text = (field: string): string => project.text(sealed[field], 'project', project.id, field);
  return {
    id: project.id, name: text('name'), description: text('description'), columns: columns.map((id) => columnView(id, text)), createdAt: iso(createdAt), encrypted: true,
    ...(takeover === null ? {} : { takenFrom: { projectId: takeover.source, status: takeover.status, sourceDeleted: takeover.sourceDeleted === true } }),
  };
}

export function ticketView(project: Project, ticket: BoardTicket, position = 0): Ticket {
  const text = (field: string): string => project.text(ticket.sealed[field], 'ticket', ticket.id, field);
  const blockedReason = text('blockedReason');
  return {
    id: ticket.id, projectId: project.id, title: text('title'), description: text('description'), column: ticket.column, position,
    group: ticket.group, blockedReason: blockedReason === '' ? null : blockedReason, priority: ticket.priority as Priority, workType: ticket.workType as WorkType | null,
    dependsOn: [...ticket.dependsOn], agentId: agentOf(project, ticket.author), assigneeId: ticket.assignee, commentCount: ticket.comments.length,
    createdAt: iso(ticket.createdAt), updatedAt: iso(ticket.updatedAt),
  };
}

export function ticketViews(project: Project): Ticket[] {
  return [...project.state.tickets.values()].filter((ticket) => ticket.deleted === null).map((ticket, index) => ticketView(project, ticket, index));
}

export function deletedTicketViews(project: Project): DeletedTicket[] {
  return [...project.state.tickets.values()].flatMap((ticket) => (ticket.deleted === null ? [] : [{
    ...ticketView(project, ticket),
    deletedAt: iso(ticket.deleted.time), deletedBy: agentOf(project, ticket.deleted.author), deletionId: `${String(ticket.deleted.seq)}:${ticket.deleted.hash}`,
  }]));
}

/** `takenOver`: what the owner stated in the takeover about the original author. Beside the text, so that nobody can type the same. */
export type CommentView = Comment & { readonly takenOver?: { readonly author: string; readonly createdAt: string; readonly note: string } };

export function commentViews(project: Project, ticket: BoardTicket): CommentView[] {
  const from = (comment: BoardComment): Pick<CommentView, 'takenOver'> => {
    const origin = originOfComment(project, comment);
    return origin === null ? {} : { takenOver: { author: origin.author, createdAt: origin.createdAt, note: 'Taken over, not signed by the author' } };
  };
  return ticket.comments.map((comment) => ({
    id: comment.id, ticketId: ticket.id, agentId: agentOf(project, comment.author) as string, createdAt: iso(comment.time),
    body: project.text(comment.body, 'comment', comment.id, 'body'), ...from(comment),
  }));
}

/** `takenOver`: a change from before the takeover, as the owner stated it. */
export type RevisionView = TicketRevision & { readonly takenOver?: { readonly author: string | null; readonly createdAt: string; readonly note: string } };

export function revisionViews(project: Project, ticket: BoardTicket): RevisionView[] {
  const readable = (field: string, value: Revision['after']): string => {
    if (value === null) return '';
    if (typeof value === 'object' && 'ct' in value) return project.text(value as Envelope, 'ticket', ticket.id, field);
    return Array.isArray(value) ? value.join(', ') : String(value as Exclude<Encodable, object>);
  };
  const origin = originOfTicket(project, ticket);
  const earlier = historyOf(project, ticket).map(({ author, time, field, before, after }, index): RevisionView => ({
    id: `taken-${String(index)}`, ticketId: ticket.id, agentId: null, field, oldValue: before, newValue: after, timestamp: time,
    takenOver: { author, createdAt: time, note: 'Taken over, not signed by the author' },
  }));
  const takenOver = origin === null ? [] : [...earlier, { id: 'origin', ticketId: ticket.id, agentId: null, field: 'origin', oldValue: '', newValue: describeOrigin(origin), timestamp: iso(ticket.createdAt) }];
  return [...takenOver, ...ticket.revisions.map(({ seq, time, author, field, before, after }) => ({
    id: `${String(seq)}-${field}`, ticketId: ticket.id, agentId: agentOf(project, author), field: field === 'assignee' ? 'assigneeId' : field,
    oldValue: readable(field, before), newValue: readable(field, after), timestamp: iso(time),
  }))].reverse();
}

const ACTIONS: Readonly<Record<string, ActivityAction>> = {
  'ticket.create': 'ticket_created', 'ticket.update': 'ticket_updated', 'ticket.delete': 'ticket_deleted', 'ticket.restore': 'ticket_restored',
  'comment.create': 'comment_added', 'project.update': 'project_updated', 'project.delete': 'project_deleted', 'project.restore': 'project_restored',
};

/** What an entry did, readable for people. Titles are the current ones. */
export function activityViews(project: Project, entry: ChainEntry): Activity[] {
  return entry.changes.flatMap((change, index): Activity[] => {
    const ticketId = ticketIdOf(change);
    const ticket = ticketId === null ? undefined : project.state.tickets.get(ticketId);
    if (isAttachment(change.kind)) {
      return [{ id: `${String(entry.seq)}-${String(index)}`, agentId: agentOf(project, entry.author), ticketId, action: 'ticket_updated', details: attachmentDetail(project, ticket, change, entry.seq), timestamp: iso(entry.time) }];
    }
    const isMove = change.kind === 'ticket.update' && change.plain?.['column'] !== undefined;
    const action = isMove ? 'ticket_moved' : ACTIONS[change.kind];
    if (action === undefined) return [];
    const title = ticket === undefined ? '' : `"${ticketView(project, ticket).title}"`;
    const verb = action.startsWith('comment') ? 'Commented on ticket' : `${action.split('_')[1]?.replace(/^\w/, (letter) => letter.toUpperCase()) ?? ''} ${action.split('_')[0] ?? ''}`;
    return [{ id: `${String(entry.seq)}-${String(index)}`, agentId: agentOf(project, entry.author), ticketId, action, details: `${verb} ${title}`.trim(), timestamp: iso(entry.time) }];
  });
}
