import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import vm from 'node:vm';
import express from 'express';
import request from 'supertest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ApolloServer } from '@apollo/server';
import { AgentboardDB } from '../../src/db/database.js';
import { BoardService } from '../../src/services/board.service.js';
import { ValidationError } from '../../src/services/errors.js';
import { createProjectRoutes } from '../../src/api/routes/projects.js';
import { createResolvers } from '../../src/graphql/resolvers.js';
import { typeDefs } from '../../src/graphql/schema.js';
import { MCP_INSTRUCTIONS, registerMcpTools } from '../../src/mcp-server.js';
import { DEFAULT_COLUMNS, MAX_COLUMN_INSTRUCTION } from '../../src/types.js';

const COLUMNS = [
  { id: 'todo', title: 'To do', instruction: 'Pick the top ticket.' },
  { id: 'doing', title: 'Doing', instruction: 'Build it.\nThen move it on.' },
  { id: 'finished', title: 'Finished' },
];
/** What a client that does not know the field sends back. */
const WITHOUT_INSTRUCTIONS = COLUMNS.map(({ id, title }) => ({ id, title }));

let db: AgentboardDB;
let service: BoardService;

beforeEach(() => {
  db = new AgentboardDB(':memory:');
  service = new BoardService(db);
});

afterEach(() => {
  db.close();
});

describe('Column instructions – storing', () => {
  it('stores trimmed instructions and leaves the field out where none is set', () => {
    const p = service.createProject('p', '', null, [
      { id: 'a', title: 'A', instruction: '  Do this.  ' },
      { id: 'b', title: 'B', instruction: '   ' },
      { id: 'c', title: 'C' },
    ]);
    expect(service.getProject(p.id).columns).toEqual([
      { id: 'a', title: 'A', instruction: 'Do this.' }, { id: 'b', title: 'B' }, { id: 'c', title: 'C' },
    ]);
    expect(service.getAllProjects()[0]!.columns[0]!.instruction).toBe('Do this.');
  });

  it('accepts exactly the maximum length and rejects more or non-text', () => {
    const withText = (instruction: unknown): unknown => [{ id: 'a', title: 'A', instruction }, { id: 'b', title: 'B' }];
    expect(service.createProject('p', '', null, withText('x'.repeat(MAX_COLUMN_INSTRUCTION))).columns[0]!.instruction)
      .toHaveLength(MAX_COLUMN_INSTRUCTION);
    for (const invalid of ['x'.repeat(MAX_COLUMN_INSTRUCTION + 1), 42, null, {}]) {
      expect(() => service.createProject('p', '', null, withText(invalid))).toThrow(ValidationError);
    }
  });

  it('keeps an instruction by column id when a client omits the field, even when renaming and reordering', () => {
    const p = service.createProject('p', '', null, COLUMNS);
    const updated = service.updateProject(p.id, {
      columns: [{ id: 'doing', title: 'Renamed' }, { id: 'todo', title: 'To do' }, { id: 'new', title: 'New' }],
    });
    expect(updated.columns).toEqual([
      { id: 'doing', title: 'Renamed', instruction: COLUMNS[1]!.instruction },
      { id: 'todo', title: 'To do', instruction: COLUMNS[0]!.instruction },
      { id: 'new', title: 'New' },
    ]);
  });

  it('deletes with an empty text, replaces with a new one, and logs old and new text', () => {
    const actor = db.createAgent('editor').id;
    const p = service.createProject('p', '', null, COLUMNS);
    const updated = service.updateProject(p.id, {
      columns: [{ id: 'todo', title: 'To do', instruction: '' }, { id: 'doing', title: 'Doing' }, { id: 'finished', title: 'Finished', instruction: 'Rest.' }],
    }, actor);
    expect(updated.columns).toEqual([
      { id: 'todo', title: 'To do' }, COLUMNS[1], { id: 'finished', title: 'Finished', instruction: 'Rest.' },
    ]);
    const entry = db.getAllAuditEntries().find((e) => e.method === 'UPDATE')!;
    expect(JSON.parse(entry.requestBody)).toMatchObject({ changedInstructions: [
      { column: 'todo', oldValue: COLUMNS[0]!.instruction, newValue: '' },
      { column: 'finished', oldValue: '', newValue: 'Rest.' },
    ] });
  });

  it('logs the text lost with a removed column, and nothing for an unchanged or renamed one', () => {
    const logged = (name: string, updates: { name?: string; columns?: unknown }): unknown => {
      service.updateProject(service.createProject(name, '', null, COLUMNS).id, updates);
      const entry = db.getAllAuditEntries().find((e) => e.method === 'UPDATE' && e.path.includes(name))!;
      return (JSON.parse(entry.requestBody) as Record<string, unknown>)['changedInstructions'];
    };
    expect(logged('name only', { name: 'name only 2' })).toBeUndefined();
    expect(logged('retitled', { columns: WITHOUT_INSTRUCTIONS.map((c) => ({ ...c, title: `${c.title}!` })) })).toEqual([]);
    expect(logged('removed', { columns: WITHOUT_INSTRUCTIONS.slice(1) }))
      .toEqual([{ column: 'todo', oldValue: COLUMNS[0]!.instruction, newValue: '' }]);
  });

  it('REST keeps, deletes and validates like the service', async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/projects', createProjectRoutes(service));
    const key = service.getOrCreateAdminKey();
    const p = service.createProject('p', '', null, COLUMNS);

    const put = await request(app).put(`/api/projects/${p.id}/columns`).send({ columns: WITHOUT_INSTRUCTIONS });
    expect(put.body.columns).toEqual(COLUMNS);
    const patch = await request(app).patch(`/api/projects/${p.id}`).set('X-Admin-Key', key).send({ columns: WITHOUT_INSTRUCTIONS });
    expect(patch.body.columns).toEqual(COLUMNS);
    const tooLong = await request(app).put(`/api/projects/${p.id}/columns`)
      .send({ columns: [{ ...COLUMNS[0], instruction: 'x'.repeat(MAX_COLUMN_INSTRUCTION + 1) }, COLUMNS[1]] });
    expect(tooLong.status).toBe(400);
    const cleared = await request(app).put(`/api/projects/${p.id}/columns`)
      .send({ columns: WITHOUT_INSTRUCTIONS.map((c) => ({ ...c, instruction: '' })) });
    expect(cleared.body.columns).toEqual(WITHOUT_INSTRUCTIONS);
    expect((await request(app).get(`/api/projects/${p.id}`)).body.columns).toEqual(WITHOUT_INSTRUCTIONS);
  });

  it('GraphQL returns the instruction, null when unset', async () => {
    service.createProject('p', '', null, COLUMNS);
    const server = new ApolloServer({ typeDefs, resolvers: createResolvers(db) });
    const response = await server.executeOperation({ query: '{ projects { columns { id instruction } } }' });
    const { singleResult } = response.body as { singleResult: { data: unknown } };
    await server.stop();
    expect(JSON.parse(JSON.stringify(singleResult.data))).toEqual({ projects: [{ columns: [
      { id: 'todo', instruction: COLUMNS[0]!.instruction }, { id: 'doing', instruction: COLUMNS[1]!.instruction }, { id: 'finished', instruction: null },
    ] }] });
  });
});

// A real client over the real protocol: argument schemas are applied, so a
// field missing from a tool's schema would be dropped here as in production.
describe('Column instructions – what an MCP client sees', () => {
  let client: Client;
  let projectId: string;
  let ticketId: string;

  async function call(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as [{ text: string }])[0].text;
    if (result.isError === true) throw new Error(text);
    return JSON.parse(text) as Record<string, unknown>;
  }

  beforeEach(async () => {
    const agentId = db.createAgent('bot').id;
    const server = new McpServer({ name: 'agentboard', version: '1.0.0' }, { instructions: MCP_INSTRUCTIONS });
    registerMcpTools(server, service, agentId, 'bot');
    client = new Client({ name: 'test', version: '1.0.0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    projectId = (await call('create_project', { name: 'p', columns: COLUMNS }))['id'] as string;
    ticketId = service.createTicket(projectId, 'T').id;
  });

  afterEach(async () => {
    await client.close();
  });

  it('is told on connect to follow the instructions and where new tickets go', () => {
    expect(client.getInstructions()).toContain('columnInstruction');
    expect(client.getInstructions()).toContain('Create new tickets that need a process in the first column');
  });

  it('create_project and update_project store it, get_project returns it', async () => {
    expect((await call('get_project', { project_id: projectId }))['columns']).toEqual(COLUMNS);
    const changed = [{ ...COLUMNS[0], instruction: 'New text' }, ...WITHOUT_INSTRUCTIONS.slice(1)];
    await call('update_project', { project_id: projectId, columns: changed });
    expect((await call('get_project', { project_id: projectId }))['columns']).toEqual([changed[0], COLUMNS[1], COLUMNS[2]]);
  });

  it('list_projects names the columns but leaves their instructions out, in batch too', async () => {
    const list = await call('list_projects', {}) as unknown as { columns: unknown }[];
    expect(list[0]!.columns).toEqual(WITHOUT_INSTRUCTIONS);
    const [batched] = await call('batch', { operations: [{ op: 'list_projects' }] }) as unknown as { result: unknown }[];
    expect(batched!.result).toEqual(list);
    expect(service.getProject(projectId).columns).toEqual(COLUMNS);
  });

  it('get_ticket returns the instruction of the current column', async () => {
    expect((await call('get_ticket', { project_id: projectId, ticket_id: ticketId }))['columnInstruction']).toBe(COLUMNS[0]!.instruction);
  });

  it('move_ticket returns the instruction of the TARGET column, none for a column without one', async () => {
    expect((await call('move_ticket', { project_id: projectId, ticket_id: ticketId, column: 'doing' }))['columnInstruction']).toBe(COLUMNS[1]!.instruction);
    expect(await call('move_ticket', { project_id: projectId, ticket_id: ticketId, column: 'finished' })).not.toHaveProperty('columnInstruction');
  });

  it('update_ticket returns it only when the column changes', async () => {
    const target = { project_id: projectId, ticket_id: ticketId };
    expect(await call('update_ticket', { ...target, title: 'T2' })).not.toHaveProperty('columnInstruction');
    expect(await call('update_ticket', { ...target, column: 'todo' })).not.toHaveProperty('columnInstruction');
    expect((await call('update_ticket', { ...target, column: 'doing' }))['columnInstruction']).toBe(COLUMNS[1]!.instruction);
  });

  it('move_ticket_to_project returns the instruction of the target project', async () => {
    const other = service.createProject('other', '', null, [{ id: 'todo', title: 'To do', instruction: 'Other rules.' }, { id: 'end', title: 'End' }]);
    const moved = await call('move_ticket_to_project', { project_id: projectId, ticket_id: ticketId, target_project_id: other.id });
    expect(moved['columnInstruction']).toBe('Other rules.');
  });

  it('list_tickets carries it once with a column filter and never per ticket', async () => {
    service.createTicket(projectId, 'second');
    const filtered = await call('list_tickets', { project_id: projectId, column: 'todo' });
    expect(filtered['columnInstruction']).toBe(COLUMNS[0]!.instruction);
    expect(filtered['data']).toHaveLength(2);
    for (const ticket of filtered['data'] as unknown[]) expect(ticket).not.toHaveProperty('columnInstruction');
    expect(JSON.stringify(await call('list_tickets', { project_id: projectId }))).not.toContain('columnInstruction');
  });

  it('batch answers like the individual tools', async () => {
    const target = { project_id: projectId, ticket_id: ticketId };
    const results = await call('batch', { operations: [
      { op: 'update_project', args: { project_id: projectId, columns: WITHOUT_INSTRUCTIONS } },
      { op: 'get_ticket', args: target },
      { op: 'update_ticket', args: { ...target, column: 'doing' } },
      { op: 'move_ticket', args: { ...target, column: 'todo' } },
      { op: 'list_tickets', args: { project_id: projectId, column: 'todo' } },
    ] }) as unknown as { ok: boolean; result: Record<string, unknown> }[];
    expect(results.every((r) => r.ok)).toBe(true);
    expect(results[0]!.result['columns']).toEqual(COLUMNS);
    // Each text once: at the first ticket seen in that column
    expect(results.slice(1).map((r) => r.result['columnInstruction'])).toEqual([
      COLUMNS[0]!.instruction, COLUMNS[1]!.instruction, undefined, undefined,
    ]);
    expect(results[3]!.result).toMatchObject({ id: ticketId, column: 'todo' });
    expect(results[4]!.result).toMatchObject({ total: 1 });
  });

  it('batch repeats a text for another project, another column and after a change', async () => {
    const same = [{ id: 'todo', title: 'To do', instruction: 'Same.' }, { id: 'doing', title: 'Doing', instruction: 'Same.' }];
    const [a, b] = ['a', 'b'].map((name) => service.createProject(name, '', null, same).id) as [string, string];
    const inA = { project_id: a, ticket_id: service.createTicket(a, 'T').id };
    const inB = { project_id: b, ticket_id: service.createTicket(b, 'T').id };
    const results = await call('batch', { operations: [
      { op: 'get_ticket', args: inA },
      { op: 'get_ticket', args: inB },
      { op: 'move_ticket', args: { ...inA, column: 'doing' } },
      { op: 'get_ticket', args: inA },
      { op: 'update_project', args: { project_id: a, columns: [same[0], { ...same[1], instruction: 'Changed.' }] } },
      { op: 'get_ticket', args: inA },
      { op: 'list_tickets', args: { project_id: b, column: 'doing' } },
    ] }) as unknown as { result: Record<string, unknown> }[];
    expect(results.map((r) => r.result['columnInstruction'])).toEqual(['Same.', 'Same.', 'Same.', undefined, undefined, 'Changed.', 'Same.']);
    // The next call starts afresh
    const next = await call('batch', { operations: [{ op: 'get_ticket', args: inB }] }) as unknown as { result: Record<string, unknown> }[];
    expect(next[0]!.result['columnInstruction']).toBe('Same.');
  });

  it('batch shows a text again that was changed and changed back', async () => {
    const args = { project_id: projectId, ticket_id: ticketId };
    const change = (instruction: string): unknown => ({ op: 'update_project', args: { project_id: projectId, columns: [{ id: 'todo', title: 'To do', instruction }, ...COLUMNS.slice(1)] } });
    const read = { op: 'get_ticket', args };
    const results = await call('batch', { operations: [change('A2'), read, change('A3'), read, change('A2'), read, read] }) as unknown as { op: string; result: Record<string, unknown> }[];
    expect(results.filter((r) => r.op === 'get_ticket').map((r) => r.result['columnInstruction'])).toEqual(['A2', 'A3', 'A2', undefined]);
  });
});

describe('Default workflow', () => {
  it('gives every default column an instruction the validation accepts', () => {
    expect(service.createProject('p', '', null, DEFAULT_COLUMNS).columns).toEqual(DEFAULT_COLUMNS);
    for (const column of DEFAULT_COLUMNS) expect(column.instruction, column.id).toBeTruthy();
  });

  it('is known to the UI: English texts match and every one has a German translation', () => {
    const noop = (): void => undefined;
    const context = {
      window: {} as Record<string, unknown>,
      document: { documentElement: { dataset: {} }, addEventListener: noop },
      localStorage: { getItem: (): null => null },
      navigator: { language: 'de' },
    };
    vm.runInNewContext(fs.readFileSync(new URL('../../public/i18n.js', import.meta.url), 'utf8'), context);
    const { t, english } = context.window['i18n'] as { t: (key: string) => string; english: (key: string) => string };
    for (const { id, title, instruction } of DEFAULT_COLUMNS) {
      expect(english(`instruction.${id}`), id).toBe(instruction);
      expect(t(`instruction.${id}`), id).not.toBe(instruction);
      expect(t(title), id).not.toBe(title);
    }
  });
});
