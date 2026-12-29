import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fingerprint, generateKeyPair, keyId } from '../../src/e2e/keys.js';
import { signOwnerLine } from '../../src/e2e/owner-change.js';
import { OwnerDoor } from '../src/owner.js';
import { pairAgent } from '../src/pairing.js';
import { Workspace } from '../src/project.js';
import { replaceOwner } from '../src/replace-owner.js';
import { LocalUi } from '../src/ui.js';
import { boardTools } from '../src/mcp.js';
import { ADMIN_KEY, codeOf, TestServer } from './server.js';

const root = path.resolve(import.meta.dirname, '../..');
const FILES = { board: path.join(root, 'public'), local: path.join(root, 'client/public'), marked: '', dompurify: '' };
const passkey = (): object => ({ credentialId: randomBytes(32).toString('base64'), name: 'Key', prfInput: randomBytes(32).toString('base64'), prf: randomBytes(32).toString('base64') });

const announced: string[] = [];
let server: TestServer;
const open: LocalUi[] = [];
type Call = (method: string, route: string, body?: unknown, more?: Record<string, string>) => Promise<{ status: number; body: any }>; // eslint-disable-line @typescript-eslint/no-explicit-any
async function board(name: string): Promise<Call> {
  const ui = new LocalUi(await OwnerDoor.connect(server.store(name), server.address, server.fingerprint, ADMIN_KEY, (text) => { announced.push(text); }), FILES);
  open.push(ui);
  const address = new URL(await ui.start());
  const headers = { 'X-Agentboard-Token': address.hash.replace('#token=', ''), 'Content-Type': 'application/json' };
  return async (method, route, body, more = {}) => {
    const response = await fetch(address.origin + route, { method, headers: { ...headers, ...more }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json().catch(() => null) };
  };
}
beforeEach(async () => { vi.spyOn(console, 'error').mockImplementation(() => undefined); server = await new TestServer().start(); });
afterEach(async () => { for (const ui of open.splice(0)) await ui.stop(); await server.stop(); vi.restoreAllMocks(); });

it('leads the person through the change, on two computers', async () => {
  const laptop = await board('laptop');
  expect((await laptop('GET', '/api/local/owner')).status).toBe(423);
  const { phrase } = (await laptop('GET', '/api/local/door')).body.offer;
  expect((await laptop('POST', '/api/local/door/protect', { password: 'correct-Horse7battery staple', phrase, passkeys: [passkey()] })).status).toBe(200);
  const { body: project } = await laptop('POST', '/api/projects', { name: 'Secret' });
  const office = await board('office');
  await office('POST', '/api/local/door/unlock', { password: 'correct-Horse7battery staple', phrase });
  expect((await office('POST', '/api/local/door/confirm')).status).toBe(200);
  // Joined by unlocking, and no agent
  expect((await laptop('GET', '/api/local/owner')).body.computers).toHaveLength(2);
  expect((await office('GET', '/api/agents')).body).toEqual([]);
  const { body: ticket } = await office('POST', `/api/projects/${String(project.id)}/tickets`, { title: 'From the office' });
  expect(ticket.agentId).toBeNull();

  expect((await laptop('POST', '/api/local/owner/offer', {})).status).toBe(400);
  await laptop('POST', '/api/local/door/change', { keys: true });
  expect(announced.at(-1)).toMatch(/new owner keys/);
  const { body: offer } = await laptop('POST', '/api/local/owner/offer', { code: codeOf(announced) });
  const factors = { password: 'another-Horse8battery staple', phrase: offer.phrase, passkeys: [passkey()] };
  expect((await laptop('POST', '/api/local/owner/change', { ...factors, admin_key: 'wrong' })).status).toBe(403);
  expect((await laptop('POST', '/api/local/owner/change', { ...factors, admin_key: ADMIN_KEY })).body).toEqual({ open: true });
  const { body: status } = await laptop('GET', '/api/local/owner');
  expect(status.fingerprint).toBe(offer.sheet.ownerFingerprint);
  expect((await laptop('GET', '/api/local/status')).body).toMatchObject({ outdated: 1, problem: null });
  expect((await laptop('POST', `/api/projects/${String(project.id)}/tickets`, { title: 'x' })).status).toBe(403);
  const [{ members, head }] = status.projects;
  expect((await laptop('POST', `/api/local/owner/projects/${String(project.id)}`, { confirmed: [], head: { ...head, hash: '' } })).status).toBe(409);
  expect((await laptop('POST', `/api/local/owner/projects/${String(project.id)}`, { confirmed: members.map(({ key }: { key: string }) => key), head })).status).toBe(200);
  expect((await laptop('GET', '/api/local/status')).body).toMatchObject({ outdated: 0 });

  // The other one is still open: it stops, says why, and gets in with the new factors
  expect((await office('POST', `/api/projects/${String(project.id)}/tickets`, { title: 'x' })).body.error).toMatch(/new factors/);
  expect((await office('GET', '/api/local/status')).body.problem).toMatch(/Lock this one/);
  await office('POST', '/api/local/door/lock');
  const answer = await office('POST', '/api/local/door/unlock', { password: factors.password, phrase: factors.phrase });
  expect(answer.body).toEqual({ compare: status.fingerprint });
  expect((await office('POST', '/api/local/door/confirm')).status).toBe(200);
  expect((await office('POST', `/api/projects/${String(project.id)}/tickets`, { title: 'Again' })).status).toBe(200);

  // The earlier keys of both are gone although they were confirmed
  const { computers } = (await laptop('GET', '/api/local/owner')).body;
  expect(computers).toHaveLength(2);
  for (const { id } of computers.filter(({ current }: { current: boolean }) => !current)) expect((await laptop('DELETE', `/api/local/owner/computers/${String(id)}`)).status).toBe(200);
  expect((await laptop('DELETE', `/api/local/owner/computers/${String(computers.find(({ current }: { current: boolean }) => current).id)}`)).status).toBe(400);
  expect((await office('POST', `/api/projects/${String(project.id)}/tickets`, { title: 'x' })).body.error).toMatch(/was removed/);
  expect((await office('POST', '/api/local/owner/computer')).status).toBe(200);
  expect((await office('POST', `/api/projects/${String(project.id)}/tickets`, { title: 'Back' })).status).toBe(200);
});

it('names projects from which a computer could not be removed', async () => {
  const laptop = await board('laptop');
  const { phrase } = (await laptop('GET', '/api/local/door')).body.offer;
  await laptop('POST', '/api/local/door/protect', { password: 'correct-Horse7battery staple', phrase, passkeys: [] });
  const { body: project } = await laptop('POST', '/api/projects', { name: 'Secret' });
  expect((await laptop('DELETE', `/api/projects/${String(project.id)}`, { expected_version: project.version_id })).status).toBe(200);
  const { body: second } = await laptop('POST', '/api/projects', { name: 'Second' });
  server.tamper = (req, answer): unknown => (req.path.includes(second.id) ? { nonsense: true } : answer);
  const answer = await laptop('DELETE', '/api/local/owner/computers/unknown');
  expect(answer.status).toBe(409);
  expect(answer.body.error).toContain(second.id);
  const { projects } = (await laptop('GET', '/api/local/owner')).body;
  expect(projects.find(({ id }: { id: string }) => id === second.id)).toMatchObject({ problem: expect.any(String) as unknown, head: null });
  server.tamper = undefined;
  // Removed for good: nothing left to change
  const { body: [deleted] } = await laptop('GET', '/api/trash');
  expect((await laptop('DELETE', `/api/trash/${String(project.id)}`, { deletion_id: deleted.deletionId })).status).toBe(200);
  expect((await laptop('GET', '/api/local/owner')).body.projects.map(({ id }: { id: string }) => id)).toEqual([second.id]);
});

it('gives an agent a warning but no way to confirm new keys', async () => {
  const owner = await server.owner();
  const project = await owner.create('Secret', '', [{ id: 'todo', title: 'To do' }, { id: 'done', title: 'Done' }]);
  const agent = await server.agent(owner, 'Hermes', [project.id]);
  const next = generateKeyPair();
  server.db.setSetting('e2e_owner_keys', JSON.stringify(next.publicKeys));
  server.db.setSetting('e2e_owner_line', JSON.stringify(signOwnerLine(next, [agent.identity.owner])));
  await replaceOwner(server.store('Hermes'), () => Promise.resolve(fingerprint(next.publicKeys)));
  const store = server.store('Hermes');
  expect(keyId(store.requireIdentity().owner)).toBe(keyId(next.publicKeys));
  const tools = boardTools(new Workspace(store.requireIdentity(), store));
  expect(Object.keys(tools).filter((name) => /owner|confirm/.test(name))).toEqual([]);
  expect(await tools['get_project']?.run({ project_id: project.id })).toMatchObject({ warning: expect.stringContaining('earlier keys') as unknown });
});

const PASSWORD = 'correct-Horse7battery staple';
async function setUp(name = 'laptop'): Promise<{ laptop: Call; phrase: string }> {
  const laptop = await board(name);
  const { phrase } = (await laptop('GET', '/api/local/door')).body.offer;
  await laptop('POST', '/api/local/door/protect', { password: PASSWORD, phrase, passkeys: [passkey()] });
  return { laptop, phrase };
}
async function changeKeys(call: Call): Promise<void> {
  await call('POST', '/api/local/door/change', { keys: true });
  const { body: offer } = await call('POST', '/api/local/owner/offer', { code: codeOf(announced) });
  expect((await call('POST', '/api/local/owner/change', { password: 'another-Horse8battery staple', phrase: offer.phrase, passkeys: [passkey()], admin_key: ADMIN_KEY })).status).toBe(200);
}
/** The whole pairing over the local board. */
async function pair(call: Call, name: string, projects: string[]): Promise<string> {
  const { body: { id, code } } = await call('POST', '/api/local/invitations', { name, project_ids: projects });
  const paired = pairAgent(server.store(name), code, () => undefined, 10);
  await expect.poll(async () => (await call('GET', `/api/local/invitations/${String(id)}`)).body?.number, { timeout: 5000 }).toBeDefined();
  expect((await call('POST', `/api/local/invitations/${String(id)}/approve`)).status).toBe(200);
  return (await paired).agentId as string;
}
interface Listed { id: string; deactivatedAt: string | null }

it('removes an agent from every project it can, and says where it still is', async () => {
  const { laptop } = await setUp();
  const [one, two, three] = await Promise.all(['One', 'Two', 'Three'].map(async (name) => String((await laptop('POST', '/api/projects', { name })).body.id))) as [string, string, string];
  const hermes = await pair(laptop, 'Hermes', [one, two, three]);
  await changeKeys(laptop);
  // Approved with the new keys and still in the projects with the old ones
  for (const id of [two]) {
    const { projects } = (await laptop('GET', '/api/local/owner')).body;
    const { members, head } = projects.find((project: { id: string }) => project.id === id);
    await laptop('POST', `/api/local/owner/projects/${id}`, { confirmed: members.map(({ key }: { key: string }) => key), head });
  }
  const answer = await laptop('DELETE', `/api/local/members/${hermes}`);
  expect(answer.status).toBe(409);
  for (const [name, id] of [['One', one], ['Three', three]]) expect(answer.body.error).toContain(`"${String(name)}" (${String(id)})`);
  expect(answer.body.error).not.toContain(two);
  expect(answer.body.messages[1]).toMatchObject({ values: { reason: [expect.stringContaining('earlier keys')] } });
  const { projects } = (await laptop('GET', '/api/local/owner')).body;
  const isIn = (id: string): boolean => projects.find((project: { id: string }) => project.id === id).members.some((member: { id: string }) => member.id === hermes);
  expect([one, two, three].map(isIn)).toEqual([true, false, true]);
  // An unreadable one does not stop the others either, and the prepared agent is forgotten
  const iris = await pair(laptop, 'Iris', []);
  server.tamper = (req, real): unknown => (req.path.includes(one) ? { nonsense: true } : real);
  expect((await laptop('DELETE', `/api/local/members/${iris}`)).body.error).toContain(one);
  server.tamper = undefined;
  expect((await laptop('GET', '/api/agents')).body.map(({ id }: Listed) => id)).not.toContain(iris);
});

it('creates no code for an agent or project that still belongs to the earlier keys', async () => {
  const { laptop } = await setUp();
  const { body: one } = await laptop('POST', '/api/projects', { name: 'One' });
  const hermes = await pair(laptop, 'Hermes', [one.id]);
  await changeKeys(laptop);
  const before = server.requests.length;
  for (const body of [{ agent_id: hermes, project_ids: [] }, { name: 'Hermes' }, { name: 'New', project_ids: [one.id] }]) {
    const answer = await laptop('POST', '/api/local/invitations', body);
    expect(answer.status).toBe(409);
    expect(answer.body.error).toMatch(/earlier owner keys: "One"/);
  }
  expect(server.requests.slice(before).filter((request) => request.startsWith('POST'))).toEqual([]);
  expect(await pair(laptop, 'New', [])).toBeDefined();
});

it('does not show an agent as a member that another computer has removed', async () => {
  const { laptop, phrase } = await setUp();
  const { body: one } = await laptop('POST', '/api/projects', { name: 'One' });
  const hermes = await pair(laptop, 'Hermes', [one.id]);
  const office = await board('office');
  await office('POST', '/api/local/door/unlock', { password: PASSWORD, phrase });
  await office('POST', '/api/local/door/confirm');
  const state = async (): Promise<unknown> => (await laptop('GET', '/api/agents')).body.find(({ id }: Listed) => id === hermes)?.deactivatedAt;
  expect(await state()).toBeNull();
  expect((await office('DELETE', `/api/local/members/${hermes}`)).status).toBe(200);
  await expect.poll(state, { timeout: 5000 }).not.toBeNull();
});

it('shows once what the earlier keys had allowed to be readable', async () => {
  const { laptop } = await setUp();
  await laptop('POST', '/api/projects', { name: 'Secret' });
  const [website, trap] = [server.service.createProject('Website').id, server.service.createProject('Secret').id];
  const owner = open[0] as unknown as { opened: Workspace };
  await owner.opened.directory.sign({ [website]: 'plain', [trap]: 'plain' }, { [website]: 'Website', [trap]: 'Shop' });
  await changeKeys(laptop);
  const { body: list } = await laptop('GET', '/api/local/owner/plain');
  expect(list.find(({ id }: Listed) => id === website)).toEqual({ id: website, name: 'Website', names: ['Website'], isTwin: false, isOdd: false });
  expect(list.find(({ id }: Listed) => id === trap)).toEqual({ id: trap, name: 'Secret', names: ['Shop'], isTwin: true, isOdd: false });
  expect((await laptop('POST', '/api/local/owner/plain', { projects: [{ id: website, name: 'Other' }] })).status).toBe(409);
  expect((await laptop('POST', '/api/local/owner/plain', { projects: [{ id: website, name: 'Website' }] })).status).toBe(200);
  expect((await laptop('GET', '/api/local/owner/plain')).body).toEqual([]);
  expect(server.service.directory.read()).toMatchObject({ directory: { names: { [website]: 'Website' } } });
  expect(JSON.stringify(server.service.directory.read())).not.toContain(trap);
});

describe('joining two owner keys that were made after the same backup', () => {
  const FIRST = 'correct-Horse7battery staple';
  const unlock = async (at: Call, password: string, phrase: string): Promise<void> => {
    const answer = await at('POST', '/api/local/door/unlock', { password, phrase });
    expect(answer.status).toBe(200);
    if (answer.body.compare !== undefined) expect((await at('POST', '/api/local/door/confirm')).status).toBe(200);
  };
  const newKeys = async (at: Call, password: string): Promise<string> => {
    await at('POST', '/api/local/door/change', { keys: true });
    const { phrase } = (await at('POST', '/api/local/owner/offer', { code: codeOf(announced) })).body;
    expect((await at('POST', '/api/local/owner/change', { password, phrase, passkeys: [passkey()], admin_key: ADMIN_KEY })).status).toBe(200);
    return phrase;
  };

  it.each(['own', 'other'])('asks for the code, two factors of the other keys, new ones and the admin key (keeps: %s)', async (keep) => {
    const first = await board('laptop');
    const { phrase } = (await first('GET', '/api/local/door')).body.offer;
    await first('POST', '/api/local/door/protect', { password: FIRST, phrase, passkeys: [passkey()] });
    await unlock(await board('office'), FIRST, phrase);
    const backup = server.backup();
    const atLaptop = await newKeys(first, 'laptop-Horse8battery staple');
    const { body: mine } = await first('POST', '/api/projects', { name: 'Laptop' });
    const laptopKeys = (await first('GET', '/api/local/owner')).body.fingerprint;
    server.replaceAndRun(backup);
    const office = await board('office');
    await unlock(office, FIRST, phrase);
    const atOffice = await newKeys(office, 'office-Horse8battery staple');
    const { body: other } = await office('POST', '/api/projects', { name: 'Office' });
    const officeKeys = (await office('GET', '/api/local/owner')).body.fingerprint;

    const laptop = await board('laptop');
    expect((await laptop('POST', '/api/local/owner/join/offer', { code: '000 000', factors: {}, keep })).status).toBe(423);
    await unlock(laptop, 'laptop-Horse8battery staple', atLaptop);
    // The pages look for the beginning of this text
    expect((await laptop('GET', '/api/local/door')).body.warning).toMatch(/^After the same backup, new owner keys/);
    // The server does not take what the other keys have not signed
    expect((await laptop('GET', '/api/local/owner/restore')).body).toMatchObject({ projects: [], closed: [], refused: [{ id: mine.id, name: 'Laptop' }] });
    const factors = { password: 'office-Horse8battery staple', phrase: atOffice };
    await laptop('POST', '/api/local/door/change', { join: true });
    expect((await laptop('POST', '/api/local/owner/join/offer', { code: 'wrong', factors, keep })).status).toBe(400);
    expect((await laptop('POST', '/api/local/owner/join/offer', { code: codeOf(announced), factors: { ...factors, password: 'wrong' }, keep })).status).toBe(400);
    await laptop('POST', '/api/local/door/change', { join: true });
    const { status, body: offer } = await laptop('POST', '/api/local/owner/join/offer', { code: codeOf(announced), factors, keep });
    expect(status).toBe(200);
    expect(offer.sheet.ownerFingerprint).toBe(keep === 'own' ? laptopKeys : officeKeys);
    const joined = { password: 'joined-Horse9battery staple', phrase: offer.phrase, passkeys: [passkey()] };
    expect((await laptop('POST', '/api/local/owner/join', { ...joined, admin_key: 'wrong' })).status).toBe(403);
    expect((await laptop('POST', '/api/local/owner/join', { ...joined, admin_key: ADMIN_KEY })).body).toEqual({ open: true });
    expect((await laptop('GET', '/api/local/door')).body.warning).toBeNull();
    expect((await laptop('GET', '/api/local/owner')).body.fingerprint).toBe(offer.sheet.ownerFingerprint);
    // This computer hands over what the backup does not have
    const { projects: [found], refused } = (await laptop('GET', '/api/local/owner/restore')).body;
    expect(refused).toEqual([]);
    if (keep === 'other') {
      // The page looks for the beginning of this text as well, and leads to the page of the keys
      expect(found.problem).toMatch(/^This project still belongs to earlier owner keys/);
      const { members, head } = (await laptop('GET', '/api/local/owner')).body.projects.find((project: { id: string }) => project.id === mine.id);
      expect((await laptop('POST', `/api/local/owner/projects/${String(mine.id)}`, { confirmed: members.map(({ key }: { key: string }) => key), head })).status).toBe(200);
    }
    const { projects } = (await laptop('GET', '/api/local/owner/restore')).body;
    expect(projects).toMatchObject([{ id: mine.id, problem: null }]);
    for (const { id, head } of projects) expect((await laptop('POST', `/api/local/owner/restore/projects/${String(id)}/close`, { head })).status).toBe(200);
    await laptop('POST', '/api/local/owner/restore/finish');
    for (const [project, name] of [[mine, 'Laptop'], [other, 'Office']]) expect((await laptop('GET', `/api/projects/${String(project.id)}`)).body.name).toBe(name);
  });
});

it('changes the admin key from the local board, which stays signed in', async () => {
  const laptop = await board('laptop');
  const { phrase } = (await laptop('GET', '/api/local/door')).body.offer;
  await laptop('POST', '/api/local/door/protect', { password: 'correct-Horse7battery staple', phrase, passkeys: [passkey()] });
  // As on a server whose key does not come from its environment
  server.db.deleteSetting('admin_key_from_environment');
  const next = `admin-${randomBytes(32).toString('hex')}`;
  expect((await laptop('POST', '/api/admin/key', { new_key: next })).status).toBeGreaterThanOrEqual(400);
  expect((await laptop('POST', '/api/admin/key', { new_key: next }, { 'X-Admin-Key': 'wrong' })).status).toBe(403);
  expect(server.service.isAdminKey(next)).toBe(false);
  expect((await laptop('POST', '/api/admin/key', { new_key: next }, { 'X-Admin-Key': ADMIN_KEY })).status).toBe(200);
  // The first use of the new one ends the old one
  expect(server.service.isAdminKey(next)).toBe(true);
  expect(server.service.isAdminKey(ADMIN_KEY)).toBe(false);
  expect((await laptop('POST', '/api/projects', { name: 'Still works' })).status).toBeLessThan(300);
});
