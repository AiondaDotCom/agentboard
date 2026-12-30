import { createHash } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { keyId } from '../../src/e2e/keys.js';
import type { TakeoverSource } from '../../src/e2e/takeover-source.js';
import { DEFAULT_COLUMNS, type ColumnDef } from '../../src/types.js';
import { Workspace, type Project } from '../src/project.js';
import { Rescue } from '../src/rescue.js';
import { TakeOver } from '../src/take-over.js';
import { newId } from '../src/take-over-plan.js';
import { ticketViews } from '../src/view.js';
import { ADMIN_KEY, answering, TestServer } from './server.js';

/** What the owner saves must not end up in a project that others can read. */
let server: TestServer;
let owner: Workspace;
let hermes: Workspace;
let iris: Workspace;
let shared: Project;

beforeEach(async () => {
  server = await new TestServer().start();
  owner = await server.owner();
  const { id } = await owner.create('Shared', '', DEFAULT_COLUMNS);
  hermes = await server.agent(owner, 'Hermes', [id]);
  iris = await server.agent(owner, 'Iris', [id]);
  shared = await owner.open(id);
});
afterEach(async () => { vi.restoreAllMocks(); await server.stop(); });

/** The columns the new project is going to have. */
const columnsOf = async (work: () => Promise<unknown>): Promise<readonly ColumnDef[]> => {
  let columns: readonly ColumnDef[] = [];
  const create = vi.spyOn(Workspace.prototype, 'create').mockImplementation((_name, _description, given) => { columns = given as readonly ColumnDef[]; return Promise.reject(new Error('Stopped')); });
  await expect(work()).rejects.toThrow('Stopped');
  create.mockRestore();
  expect(columns.length).toBeGreaterThan(0);
  return columns;
};
/** A member adds columns with these ids. */
const prepare = async (columns: readonly ColumnDef[]): Promise<void> => {
  const project = await hermes.open(shared.id);
  await project.updateProject({ columns: [...DEFAULT_COLUMNS, ...columns] });
};
const seenByIris = async (): Promise<string[]> => ticketViews(await iris.open(shared.id)).map(({ title }) => title);
const isPredicted = (columns: readonly ColumnDef[], secret: string, source: TakeoverSource): boolean => {
  const seed = createHash('sha256').update(secret).update(JSON.stringify(source)).digest('hex');
  return columns.some(({ id }) => source.project.columns.some((column) => id === `c${newId(seed, 'column', column.id).replaceAll('-', '').slice(0, 24)}`));
};

it('Rettung in ein geteiltes Projekt: a member who knows the new column cannot attract what the owner rescues', async () => {
  const lost = await owner.create('Only for Hermes', '', DEFAULT_COLUMNS);
  const ticket = await lost.createTicket({ title: 'Secret' });
  const rescue = new Rescue(owner);
  // As if none of its entries counted any more
  const entries = owner.store.entries(lost.id).map((entry) => ({ entry, blocks: owner.store.blocks(lost.id, { entry }) }));
  vi.spyOn(rescue as unknown as { entries: () => unknown }, 'entries').mockResolvedValue({ counted: [], others: entries, keys: server.db.e2e.wrappedKeys(lost.id, keyId(owner.identity.owner)) });
  await prepare(await columnsOf(async () => rescue.bring(await rescue.view(lost.id), 'New', [ticket])));

  const project = await rescue.bring(await rescue.view(lost.id), 'New', [ticket]);
  expect(await seenByIris()).toEqual([]);
  expect(project.id).not.toBe(shared.id);
  expect(ticketViews(project).map(({ title }) => title)).toEqual(['Secret']);
  // A second attempt finds what is there
  expect((await rescue.bring(await rescue.view(lost.id), 'New', [ticket])).id).toBe(project.id);
});

it('Sicherung vor dem Löschen des alten Projekts: does not go into a shared project either, and nobody else can know its ids', async () => {
  const old = server.service.createProject('Old').id;
  server.service.createTicket(old, 'Late secret');
  await new TakeOver(owner, old, { ...answering([]), chooseMembers: (): Promise<string[]> => Promise.resolve([]) }).run();
  const taken = (await owner.refresh()).find(({ state }) => state.takeover?.source === old) as Project;
  await taken.delete();
  await taken.purge(taken.state.deleted ?? { seq: 0, hash: '' });
  const remove = (): Promise<void> => new TakeOver(owner, old, { ...answering([]), choose: (): Promise<string> => Promise.resolve('save') }).deleteSource(() => Promise.resolve(ADMIN_KEY));
  const columns = await columnsOf(remove);
  const source = await owner.api.call<TakeoverSource & { next: null }>('GET', `/takeovers/${old}?from=0`);
  await prepare(columns);

  await remove();
  expect(await seenByIris()).toEqual([]);
  expect(server.db.getProject(old)).toBeUndefined();
  const saved = (await owner.refresh()).find(({ state }) => state.columns.length === columns.length && columns.every(({ id }) => state.columns.includes(id)));
  expect(ticketViews(saved as Project).map(({ title }) => title)).toEqual(['Late secret']);
  expect(isPredicted(columns, taken.id, source)).toBe(false);
});
