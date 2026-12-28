import { describe, expect, it } from 'vitest';
import { redactActivity, redactAudit, redactBoardEvent, type PurgeSubject } from '../../src/services/purge.js';
import type { AuditEntry, BoardEvent } from '../../src/types.js';

const ID = 'abcdef12-1111-4111-8111-111111111111';
const OTHER = 'ffffff12-1111-4111-8111-111111111111';
const subject: PurgeSubject = { ticketIds: new Set([ID]), titles: new Set(['Title']), projectId: 'project-1', projectNames: new Set(['Name']) };
const ticketOnly: PurgeSubject = { ticketIds: new Set([ID]), titles: new Set(['Title']), projectNames: new Set() };

const audit = (path: string, requestBody = '', ticketId: string | null = null): AuditEntry =>
  ({ id: '1', agentId: null, method: 'X', path, statusCode: 200, requestBody, timestamp: '', ticketId });
const gone = (path: string): object => ({ path, requestBody: '[removed]' });

describe('redacting HTTP audit entries', () => {
  it.each([
    ['full id', `/api/projects/p/tickets/${ID}`, '{"title":"x"}'],
    ['short id', '/api/projects/p/tickets/abcdef12/comments', '{"body":"x"}'],
    ['encoded # id', '/api/projects/p/tickets/%23ABCDEF/move', '{"column":"x"}'],
    ['title on creation', '/api/projects/p/tickets', '{"title":" Title ","description":"secret"}'],
    ['batch by id', '/api/batch', `{"operations":[{"op":"add_comment","args":{"ticket_id":"#abc","body":"secret"}}]}`],
    ['batch by dependency', '/api/batch', `{"operations":[{"args":{"depends_on":["${ID}"]}}]}`],
    ['unreadable body', '/api/batch', '{"broken'],
  ])('removes the body for %s', (_name, path, body) => {
    expect(redactAudit(audit(path, body), ticketOnly)).toEqual(gone(path));
  });

  it('uses the recorded ticket id', () => {
    expect(redactAudit(audit('/api/projects/p/tickets', '{"title":"was different"}', ID), ticketOnly)).toEqual(gone('/api/projects/p/tickets'));
  });

  it('keeps entries recorded for another ticket, whatever they contain', () => {
    expect(redactAudit(audit('/api/projects/project-1/tickets', '{"title":"Title","name":"Name"}', OTHER), subject)).toBeNull();
    expect(redactAudit(audit("ticket 'x'", `{"group":"Name","description":"'Name' ${ID}"}`, OTHER), subject)).toBeNull();
  });

  it('drops search texts', () => {
    expect(redactAudit(audit('/api/search?q=secret'), ticketOnly)).toEqual({ path: '/api/search', requestBody: '' });
    expect(redactAudit(audit('/api/search'), ticketOnly)).toBeNull();
  });

  it('recognises a project by path, id and name', () => {
    expect(redactAudit(audit('/api/projects/project-1', '{"name":"x"}'), subject)).toEqual(gone('/api/projects/project-1'));
    expect(redactAudit(audit('/api/projects', '{"name":"Name"}'), subject)).toEqual(gone('/api/projects'));
    expect(redactAudit(audit('/api/batch', '{"operations":[{"args":{"target_project_id":"project-1"}}]}'), subject)).toEqual(gone('/api/batch'));
  });

  it.each([
    [`/api/projects/p/tickets/${OTHER}`, '{"title":"x"}', null],
    ['/api/projects/p/tickets', '{"title":"Another","priority":3,"group":null,"column":"Title"}', null],
    ['/api/batch', '{"operations":[{"args":{"ticket_id":" ","project_id":"p"}}]}', null],
    ['/api/projects/p/tickets/%E0%A4%A', '{"title":"x"}', null],
    [`/api/projects/p/tickets/${ID}`, '', null],
    ['/api/projects?x=1', '', null],
  ])('keeps %s %s', (path, body, ticketId) => {
    expect(redactAudit(audit(path, body, ticketId), ticketOnly)).toBeNull();
  });
});

describe('redacting business entries', () => {
  it('removes entries with the id, and old ones with the same title', () => {
    expect(redactAudit(audit("ticket 'Title'", 'secret', ID), ticketOnly)).toEqual(gone(`ticket ${ID}`));
    expect(redactAudit(audit("ticket 'Title'", 'secret'), ticketOnly)).toEqual(gone('ticket [removed]'));
    expect(redactAudit(audit(`comments on ticket '${ID}'`), ticketOnly)).toEqual({ path: 'comments [removed]', requestBody: '' });
    expect(redactAudit(audit(`/projects/p/tickets/${ID}`, 'HTML draft: x'), ticketOnly)).toEqual(gone('entry [removed]'));
  });

  it('keeps entries of another ticket with the same title', () => {
    expect(redactAudit(audit("ticket 'Title'", 'other', OTHER), ticketOnly)).toBeNull();
    expect(redactAudit(audit("ticket 'Longer Title'", 'other'), ticketOnly)).toBeNull();
  });

  it('removes project names, also from entries of moved tickets', () => {
    expect(redactAudit(audit("tickets in 'Name' (column=x)", '3 total'), subject)).toEqual(gone('tickets [removed]'));
    for (const body of ["project 'Name' → 'B' (x)", "project 'B' → 'Name' (x)"]) {
      const moved = { ...audit("ticket 'Moved'", body, OTHER), method: 'MOVE' };
      expect(redactAudit(moved, subject)).toEqual(gone(`ticket ${OTHER}`));
      expect(redactAudit({ ...moved, method: 'COMMENT' }, subject)).toBeNull();
    }
    expect(redactAudit({ ...audit("ticket 'Moved'", "→ 'Name' (x)", OTHER), method: 'MOVE' }, subject)).toBeNull();
    expect(redactAudit(audit("project 'Name'", '{"name":"Name"}'), subject)).toEqual(gone('project [removed]'));
    expect(redactAudit(audit("ticket 'x'", 'in project project-1'), subject)).toEqual(gone('ticket [removed]'));
  });
});

describe('redacting activities and events', () => {
  const activity = (ticketId: string | null, details: string): Parameters<typeof redactActivity>[0] =>
    ({ id: '1', agentId: null, ticketId, action: 'ticket_moved', details, timestamp: '' });
  const event = (values: Partial<BoardEvent>): BoardEvent =>
    ({ id: 1, kind: 'x', projectId: 'p', projectName: 'P', ticketId: null, ticketTitle: 'T', actorName: 'A', detail: 'D', timestamp: '', ...values });

  it('finds activities by ticket and project name', () => {
    expect(redactActivity(activity(ID, 'x'), ticketOnly)).toBe(true);
    expect(redactActivity(activity(OTHER, 'Moved ticket "x" here from project "Name"'), subject)).toBe(true);
    expect(redactActivity(activity(OTHER, 'Moved ticket "x" to project "Name"'), subject)).toBe(true);
    expect(redactActivity(activity(null, "Read project 'Name'"), subject)).toBe(true);
    expect(redactActivity({ ...activity(OTHER, 'Read ticket "Name"'), action: 'ticket_read' }, subject)).toBe(false);
    expect(redactActivity(activity(OTHER, 'Moved to "Name"'), subject)).toBe(false);
    expect(redactActivity(activity(null, 'x'), subject)).toBe(false);
  });

  it('empties events but keeps kind, actor and time', () => {
    expect(redactBoardEvent(event({ projectId: 'project-1' }), subject)).toEqual(event({ projectId: 'project-1', projectName: '', ticketTitle: '', detail: '' }));
    expect(redactBoardEvent(event({ ticketId: ID }), ticketOnly)).toEqual(event({ ticketId: ID, ticketTitle: '', detail: '' }));
    expect(redactBoardEvent(event({ detail: 'Name' }), subject)).toEqual(event({ detail: '' }));
    expect(redactBoardEvent(event({ projectId: null }), ticketOnly)).toBeNull();
    expect(redactBoardEvent(event({ ticketId: OTHER }), subject)).toBeNull();
  });
});
