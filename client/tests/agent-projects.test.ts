import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPair, keyId } from '../../src/e2e/keys.js';
import { DEFAULT_COLUMNS } from '../../src/types.js';
import { AgentProjects, type AgentProjectsView } from '../src/agent-projects.js';
import { format } from '../src/message.js';
import { removeAgent } from '../src/owner-projects.js';
import { Workspace, type Project } from '../src/project.js';
import { TestServer, titles } from './server.js';

let server: TestServer;
let owner: Workspace;
let hermes: Workspace;
let id: string;
let one: Project;
let two: Project;
beforeEach(async () => {
  server = await new TestServer().start();
  owner = await server.owner();
  one = await owner.create('One', '', DEFAULT_COLUMNS);
  two = await owner.create('Two', '', DEFAULT_COLUMNS);
  hermes = await server.agent(owner, 'Hermes', [one.id]);
  id = hermes.identity.agentId as string;
});
afterEach(async () => { vi.restoreAllMocks(); await server.stop(); });

const add = (projects: Project[], workspace = owner): Promise<void> => new AgentProjects(workspace).change(id, projects.map((project) => project.id), []);
const remove = (projects: Project[], workspace = owner): Promise<void> => new AgentProjects(workspace).change(id, [], projects.map((project) => project.id));
const view = async (workspace = owner): Promise<AgentProjectsView | undefined> => (await new AgentProjects(workspace).view()).find((agent) => agent.id === id);
const problem = async (workspace = owner): Promise<string | null> => { const found = (await view(workspace))?.problem ?? null; return found === null ? null : format(found); };
const memberships = async (workspace = owner): Promise<string[] | undefined> => (await view(workspace))?.projects.filter(({ member }) => member).map(({ name }) => name).sort();
const keysIn = async (project: Project): Promise<string[]> => { await project.sync(); return project.state.members.filter(({ agentId }) => agentId === id).map(({ keys }) => keyId(keys)); };
/** Another computer of the owner. It has approved no agent. */
const another = (): Workspace => new Workspace(owner.identity, server.store('office'));

describe('adding', () => {
  it('needs nothing from the agent, keeps its keys and shows it the earlier content', async () => {
    await two.createTicket({ title: 'Before' });
    const files = fs.readFileSync(path.join(server.directory, 'Hermes', 'identity.json'), 'utf8');
    expect(await view()).toMatchObject({ problem: null, stays: true, projects: [{ name: 'One', member: true, problem: null }, { name: 'Two', member: false, problem: null }] });
    server.requests = [];
    await add([two]);
    expect(server.requests.filter((request) => request.includes('pairings'))).toEqual([]);
    expect(await memberships()).toEqual(['One', 'Two']);
    expect(await keysIn(two)).toEqual([keyId(hermes.identity.keys.publicKeys)]);
    expect(two.state.epoch).toBe(1);
    const theirs = await hermes.open(two.id);
    await theirs.createTicket({ title: 'From Hermes' });
    expect(titles(theirs)).toEqual(['Before', 'From Hermes']);
    expect(fs.readFileSync(path.join(server.directory, 'Hermes', 'identity.json'), 'utf8')).toBe(files);
    // Again changes nothing
    const { head } = two.state;
    await two.sync();
    await add([two]);
    expect(two.state.head.seq).toBe(head.seq + 1);
  });

  it('works on a computer that has not approved the agent, because the owner has signed its key in another project', async () => {
    await add([two], another());
    expect(await keysIn(two)).toEqual([keyId(hermes.identity.keys.publicKeys)]);
  });

  it('never takes a key from the server', async () => {
    const other = generateKeyPair().publicKeys;
    server.tamper = (req, answer): unknown => (req.path.endsWith('/agents') ? (answer as object[]).map((agent) => ({ ...agent, keys: other })) : answer);
    await add([two]);
    expect(await keysIn(two)).toEqual([keyId(hermes.identity.keys.publicKeys)]);
  });
});

describe('removing from one project', () => {
  it('starts a new key there only, and leaves the others and the pairing alone', async () => {
    await add([two]);
    const theirs = await hermes.open(two.id);
    await two.sync();
    const ticket = await two.createTicket({ title: 'Task', assignee: id });
    await theirs.sync();
    await remove([two]);
    expect([one.state.epoch, two.state.epoch]).toEqual([1, 2]);
    expect(two.state.tickets.get(ticket)?.assignee).toBeNull();
    await two.createTicket({ title: 'Later' });
    await expect(theirs.sync()).rejects.toThrow();
    expect(titles(theirs)).toEqual(['Task']);
    await (await hermes.open(one.id)).createTicket({ title: 'Goes on' });
    expect(await memberships()).toEqual(['One']);
  });

  it('keeps an agent without any project, also after a restart, and it can come back without a code', async () => {
    await remove([one]);
    const again = new Workspace(owner.identity, owner.store);
    expect(await view(again)).toMatchObject({ problem: null, stays: true });
    expect(await memberships(again)).toEqual([]);
    await one.createTicket({ title: 'In between' });
    await add([one, two], again);
    expect(titles(await hermes.open(one.id))).toEqual(['In between']);
    // Whoever is removed from all projects needs a new code, as before
    await removeAgent(again, id);
    expect(await view(again)).toBeUndefined();
    await expect(add([one], again)).rejects.toThrow(/Nothing was changed.*no access any more/s);
  });

  it('does not keep an agent another computer has removed', async () => {
    await remove([one]);
    await add([one, two]);
    await removeAgent(another(), id);
    expect(await view()).toBeUndefined();
    await expect(add([one])).rejects.toThrow(/no access any more/);
    expect(await keysIn(one)).toEqual([]);
  });

  it('says before the last removal whether the agent stays known on this computer', async () => {
    const office = another();
    expect(await view(office)).toMatchObject({ stays: false });
    // One removal on the other computer is enough: this one cannot tell why
    await add([two]);
    await remove([two], office);
    expect(await view()).toMatchObject({ stays: false });
    await remove([one]);
    expect(await view()).toBeUndefined();
  });

  it('never brings back a key another computer has replaced', async () => {
    const office = another();
    await office.refresh();
    const replaced = await server.agent(office, 'Hermes', [one.id], id);
    expect(await keysIn(one)).toEqual([keyId(replaced.identity.keys.publicKeys)]);
    await remove([one]);
    expect(await view()).toBeUndefined();
    await expect(add([two])).rejects.toThrow(/no access any more/);
  });
});

describe('an agent with two keys', () => {
  it('is added nowhere, but can be removed', async () => {
    await two.setMembers([{ agentId: id, name: 'Hermes', keys: generateKeyPair().publicKeys }]);
    const three = await owner.create('Three', '', DEFAULT_COLUMNS);
    expect(await problem()).toMatch(/two different keys/);
    await expect(add([three])).rejects.toThrow(/Nothing was changed.*two different keys/s);
    // Also if the other key is only in the trash. That project is shown, because it can be restored
    await two.delete();
    expect((await view())?.projects.find(({ name }) => name === 'Two')).toMatchObject({ member: true, deleted: true });
    await expect(add([three])).rejects.toThrow(/two different keys/);
    await remove([two]);
    await add([three]);
    expect(await keysIn(three)).toEqual([keyId(hermes.identity.keys.publicKeys)]);
  });

  it('is noticed as well when the other key comes in at the same time', async () => {
    const { publicKeys: keys } = generateKeyPair();
    const change = two.changeMembers.bind(two);
    vi.spyOn(two, 'changeMembers').mockImplementationOnce(async (work) => {
      await two.setMembers([{ agentId: id, name: 'Hermes', keys }]);
      await change(work);
    });
    await expect(add([two])).rejects.toThrow(/another key in the meantime/);
    expect(await keysIn(two)).toEqual([keyId(keys)]);
  });
});

it('says what was changed and what was not, and the same again finishes it', async () => {
  const three = await owner.create('Three', '', DEFAULT_COLUMNS);
  vi.spyOn(two, 'changeMembers').mockRejectedValueOnce(new Error('No answer'));
  const change = (): Promise<void> => new AgentProjects(owner).change(id, [two.id, three.id], [one.id]);
  const text = await change().then(() => '', (error: unknown) => (error as Error).message);
  expect(text.split('\n')).toEqual([
    `These projects were changed: "One" (${one.id}), "Three" (${three.id})`,
    'These projects were not changed, or it is not certain. Save again to repeat it:',
    `"Two" (${two.id}): No answer`,
  ]);
  expect(await memberships()).toEqual(['Three']);
  await change();
  expect(await memberships()).toEqual(['Three', 'Two']);
  await remove([three]);
  // Unknown, or deleted since the list was shown
  await expect(new AgentProjects(owner).change(id, ['unknown'], [])).rejects.toThrow(/"unknown" \(unknown\): Project not found/);
  await three.delete();
  await expect(add([three])).rejects.toThrow(/Project not found/);
});

describe('refuses to add', () => {
  it('while a project cannot be read or is hidden, because it could name another key', async () => {
    const three = await owner.create('Three', '', DEFAULT_COLUMNS);
    server.tamper = (req, answer): unknown => (req.path.includes(`/projects/${one.id}/`) ? { nothing: true } : answer);
    const fresh = new Workspace(owner.identity, server.store('fresh'));
    await expect(add([three], fresh)).rejects.toThrow(new RegExp(`cannot be read at the moment: ${one.id}`));
    server.tamper = (req, answer): unknown => (req.method === 'GET' && req.originalUrl === '/api/e2e/projects' ? (answer as { id: string }[]).filter((project) => project.id !== two.id) : answer);
    const office = another();
    expect(await problem(office)).toContain(two.id);
    await expect(add([three], office)).rejects.toThrow(two.id);
    // Taking access away goes on
    await remove([one], office);
    server.tamper = undefined;
    expect(await keysIn(one)).toEqual([]);
    expect(await keysIn(three)).toEqual([]);
  });

  it('an agent the server has blocked or removed', async () => {
    fs.cpSync(path.join(server.directory, 'Hermes'), path.join(server.directory, 'Copy'), { recursive: true });
    await hermes.open(one.id);
    const store = server.store('Copy');
    await expect(new Workspace(store.requireIdentity(), store).open(one.id)).rejects.toThrow(/two copies/);
    expect(await problem()).toMatch(/has blocked this agent/);
    await expect(add([two])).rejects.toThrow(/has blocked this agent/);
    server.service.deactivateAgent(id);
    await expect(add([two])).rejects.toThrow(/no access any more/);
    await remove([one]);
    expect(await keysIn(one)).toEqual([]);
  });

  it('while projects wait for the end of a restore', async () => {
    const backup = server.backup();
    await one.createTicket({ title: 'Only here' });
    owner = await server.restore(backup, owner);
    expect(await problem()).toMatch(/wait until you finish the restore/);
    expect((await view())?.projects.map((project) => project.problem?.text)).toEqual(Array(2).fill('Waits until you finish the restore of the server'));
    await expect(add([two])).rejects.toThrow(/Nothing was changed.*finish the restore/s);
    await expect(remove([one])).rejects.toThrow(/"One".*Waits until you finish the restore/);
  });

  it('to a project that is still being taken over, and leaves its members alone', async () => {
    const target = await owner.create('Taken', '', DEFAULT_COLUMNS, [], { source: server.service.createProject('Old', '').id, origin: '{}' });
    expect(target.state.takeover?.status).toBe('running');
    expect((await view())?.projects.find(({ name }) => name === 'Taken')?.problem?.text).toMatch(/still being taken over/);
    await expect(add([target, two])).rejects.toThrow(/changed: "Two".*"Taken".*still being taken over/s);
    expect(await keysIn(target)).toEqual([]);
    expect(await memberships()).toEqual(['One', 'Two']);
  });
});
