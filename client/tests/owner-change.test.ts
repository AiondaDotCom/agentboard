import { randomBytes, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { entryHash } from '../../src/e2e/entry.js';
import { fingerprint, generateKeyPair, keyId, sign, type KeyPair, type PublicKeys } from '../../src/e2e/keys.js';
import type { Member } from '../../src/e2e/entry.js';
import { signOwnerLine } from '../../src/e2e/owner-change.js';
import { DIRECTORY_PURPOSE } from '../../src/e2e/directory.js';
import type { StoredEntry } from '../../src/e2e/wire.js';
import { DEFAULT_COLUMNS } from '../../src/types.js';
import { computerOf, memberOf } from '../src/computer.js';
import { OwnerDoor, type NewPasskey } from '../src/owner.js';
import { AgentProjects } from '../src/agent-projects.js';
import { ownerStatus, removeAgent, removeComputer } from '../src/owner-projects.js';
import type { Project, Workspace } from '../src/project.js';
import { AllowPlain } from '../src/allow-plain.js';
import { confirmFormerPlain, formerPlain, isOdd } from '../src/former-plain.js';
import { replaceOwner } from '../src/replace-owner.js';
import { TakeOver } from '../src/take-over.js';
import type { Identity } from '../src/store.js';
import { Workspace as AnyWorkspace } from '../src/project.js';
import { forged } from './forge.js';
import { ADMIN_KEY, answering, codeOf, TestServer, titles } from './server.js';

const OLD = 'correct-Horse7battery staple';
const NEW = 'another-Horse8battery staple';
let announced: string[] = [];
const announce = (text: string): void => { announced.push(text); };
let server: TestServer;
beforeEach(async () => { announced = []; server = await new TestServer().start(); });
afterEach(async () => { vi.restoreAllMocks(); await server.stop(); });

/** Inside the router the path is shorter. */
const pathOf = ({ path }: { path: string }): string => path.replace('/api/e2e', '');
const newPasskey = (): NewPasskey => ({ credentialId: randomBytes(32).toString('base64'), name: 'Key', prfInput: randomBytes(32).toString('base64'), prf: randomBytes(32).toString('base64') });
interface Factors { password: string; phrase: string; passkeys: NewPasskey[] }
interface Computer { door: OwnerDoor; identity: Identity; workspace: Workspace }
const at = (door: OwnerDoor, identity: Identity): Computer => ({ door, identity, workspace: door.workspaceOf(identity) });
const connect = (name: string): Promise<OwnerDoor> => OwnerDoor.connect(server.store(name), server.address, server.fingerprint, ADMIN_KEY, announce);

async function setUp(): Promise<Computer & { factors: Factors }> {
  const door = await connect('laptop');
  const factors = { password: OLD, phrase: (await door.state()).offer?.phrase as string, passkeys: [newPasskey()] };
  return { ...at(door, await door.protect(factors)), factors };
}
/** As the person does it: the code comes from the terminal. */
function prepare(door: OwnerDoor): string {
  door.requestChange('keys');
  return door.prepareChange(codeOf(announced)).phrase;
}
const newFactors = (door: OwnerDoor, password = NEW): Factors => ({ password, phrase: prepare(door), passkeys: [newPasskey()] });
/** With two factors, on an empty computer or one that still has the old keys. */
async function enter(door: OwnerDoor, { password, phrase }: Factors): Promise<Computer> {
  const result = await door.unlock({ password, phrase });
  return at(door, 'compare' in result ? await door.confirm() : result);
}
async function change(door: OwnerDoor): Promise<Computer & { factors: Factors }> {
  const factors = newFactors(door);
  return { ...at(door, await door.change({ ...factors, adminKey: ADMIN_KEY })), factors };
}
const newFactorsWithoutCode = { password: NEW, phrase: 'x', passkeys: [] };
const everyone = (project: Project): Set<string> => new Set(project.state.members.map(({ keys }) => keyId(keys)));
async function changeProject(workspace: Workspace, id: string): Promise<Project> {
  const project = await workspace.open(id);
  await project.changeOwner(everyone(project), project.state.head);
  return project;
}
const confirmFor = (agent: string, { publicKeys }: KeyPair): Promise<unknown> => replaceOwner(server.store(agent), () => Promise.resolve(fingerprint(publicKeys)));
const reopen = (agent: string): Workspace => new AnyWorkspace(server.store(agent).requireIdentity(), server.store(agent));

describe('the whole way', () => {
  it('reaches all projects, computers and agents', async () => {
    const laptop = await setUp();
    const [one, two] = [await laptop.workspace.create('One', '', DEFAULT_COLUMNS), await laptop.workspace.create('Two', '', DEFAULT_COLUMNS)];
    await two.delete();
    const hermes = await server.agent(laptop.workspace, 'Hermes', [one.id]);
    await (await hermes.open(one.id)).createTicket({ title: 'Before' });
    const next = await change(laptop.door);
    expect(next.identity.former).toEqual([laptop.identity.owner]);
    expect(next.identity.computer?.id).not.toBe(laptop.identity.computer?.id);

    // Read-only until the owner has looked at the members
    const project = await next.workspace.open(one.id);
    expect(titles(project)).toEqual(['Before']);
    expect(project.warning).toMatch(/earlier keys/);
    await expect(project.createTicket({ title: 'x' })).rejects.toThrow(/earlier keys/);
    await expect((await hermes.open(one.id)).createTicket({ title: 'x' })).rejects.toThrow(/replace-owner/);
    const status = await ownerStatus(next.workspace);
    expect(status.projects.map(({ name, open, deleted }) => [name, open, deleted]).sort()).toEqual([['One', true, false], ['Two', true, true]]);
    expect(status.projects.find(({ id }) => id === one.id)?.members).toMatchObject([{ computer: true, changedKey: false }, { name: 'Hermes', computer: false, fingerprint: fingerprint(hermes.identity.keys.publicKeys) }]);

    for (const { id } of status.projects) await changeProject(next.workspace, id);
    expect((await ownerStatus(next.workspace)).projects.every(({ open }) => !open)).toBe(true);
    await project.createTicket({ title: 'After' });
    expect(project.state).toMatchObject({ epoch: 2, owner: next.identity.owner });

    // The agent does not follow by itself
    await expect(hermes.open(one.id)).rejects.toThrow(/replace-owner/);
    await expect(replaceOwner(server.store('Hermes'), () => Promise.resolve(fingerprint(generateKeyPair().publicKeys)))).rejects.toThrow(/Nothing was changed/);
    await confirmFor('Hermes', next.identity.keys);
    await expect(confirmFor('Hermes', next.identity.keys)).rejects.toThrow(/Nothing to do/);
    const again = await reopen('Hermes').open(one.id);
    await again.createTicket({ title: 'From the agent' });
    expect(titles(again)).toEqual(['Before', 'After', 'From the agent']);

    // A new agent and a new computer know the way from the beginning
    const iris = await server.agent(next.workspace, 'Iris', [one.id]);
    expect(titles(await iris.open(one.id))).toHaveLength(3);
    const phone = await enter(await connect('phone'), next.factors);
    const [read] = await phone.workspace.refresh();
    expect(phone.identity.owner).toEqual(next.identity.owner);
    await phone.workspace.join([read as Project]);
    await (await phone.workspace.open(one.id)).createTicket({ title: 'From the phone' });
    expect(titles(await iris.open(one.id))).toHaveLength(4);
  });

  it('leaves out members that are not confirmed', async () => {
    const laptop = await setUp();
    const project = await laptop.workspace.create('One', '', DEFAULT_COLUMNS);
    const hermes = await server.agent(laptop.workspace, 'Hermes', [project.id]);
    const id = await project.createTicket({ title: 'Work', assignee: hermes.identity.agentId });
    const next = await change(laptop.door);
    const opened = await next.workspace.open(project.id);
    const { head } = opened.state;
    await expect(opened.changeOwner(new Set(), { seq: head.seq, hash: '0'.repeat(64) })).rejects.toThrow(/Compare its members again/);
    await opened.changeOwner(new Set(), head);
    expect(opened.state.members).toEqual([memberOf(next.identity.computer as NonNullable<Identity['computer']>)].map((member) => expect.objectContaining({ agentId: member.agentId }) as unknown));
    expect(opened.state.tickets.get(id)?.assignee).toBeNull();
    await opened.createTicket({ title: 'Secret' });
    await confirmFor('Hermes', next.identity.keys);
    await expect(reopen('Hermes').open(project.id)).rejects.toThrow();
  });

  it('works several times, also if a project was left behind', async () => {
    const laptop = await setUp();
    const [one, two] = [await laptop.workspace.create('One', '', DEFAULT_COLUMNS), await laptop.workspace.create('Two', '', DEFAULT_COLUMNS)];
    const second = await change(laptop.door);
    await changeProject(second.workspace, one.id);
    await (await second.workspace.open(one.id)).createTicket({ title: 'Second' });
    const third = await enter(second.door, second.factors).then(({ door }) => { const factors = newFactors(door, `${NEW} 3`); return door.change({ ...factors, adminKey: ADMIN_KEY }).then((identity) => at(door, identity)); });
    for (const { id } of [one, two]) await changeProject(third.workspace, id);
    expect(titles(await third.workspace.open(one.id))).toEqual(['Second']);
    expect(third.identity.former).toHaveLength(2);
    expect((await third.workspace.readAgain(one.id, titles))).toEqual(['Second']);
  });

  it('refuses factors that somebody may know, and unprepared requests', async () => {
    const { door, factors } = await setUp();
    await expect(door.change({ ...factors, adminKey: ADMIN_KEY })).rejects.toThrow(/not prepared/);
    const next = newFactors(door);
    await expect(door.change({ ...next, password: OLD, adminKey: ADMIN_KEY })).rejects.toThrow(/new password/);
    await expect(door.change({ ...next, passkeys: factors.passkeys, adminKey: ADMIN_KEY })).rejects.toThrow(/new passkey/);
    await expect(door.change({ ...next, phrase: factors.phrase, adminKey: ADMIN_KEY })).rejects.toThrow(/not the words/);
    await expect(door.change({ ...next, adminKey: 'wrong' })).rejects.toThrow(/admin key/i);
    expect(server.service.ownerVault.read()).toMatchObject({ vault: { number: 1 } });
    door.lock();
    expect(() => door.prepareChange('')).toThrow(/locked/);
    expect(() => door.renewComputer()).toThrow(/locked/);
    await door.unlock({ password: OLD, phrase: factors.phrase });
  });
});

describe('an interruption', () => {
  const isChange = (method: string, path: string): boolean => method === 'PUT' && path === '/owner/change';

  it('before the server has decided leaves everything as it was', async () => {
    const { door, factors } = await setUp();
    vi.spyOn(server.service.ownerKeys, 'change').mockImplementation(() => { throw new Error('out of order'); });
    await expect(change(door)).rejects.toThrow();
    vi.restoreAllMocks();
    expect(await OwnerDoor.open(server.store('laptop'), announce).unlock({ passkey: factors.passkeys[0] as NewPasskey })).toHaveProperty('keys');
  });

  it('of the answer is repeated and counts once', async () => {
    const { door } = await setUp();
    let isCut = false;
    server.tamper = (req, answer): unknown => {
      if (!isChange(req.method, pathOf(req)) || isCut) return answer;
      isCut = true;
      return null;
    };
    const { identity } = await change(door);
    expect(server.service.e2e.getOwner()).toEqual(identity.owner);
    expect(server.service.ownerVault.read()).toMatchObject({ vault: { number: 2 } });
  });

  it.each(['no answer at all', 'vault.json', 'owner.json'])('after the server has decided (%s) can be continued here and on an empty computer', async (step) => {
    const laptop = await setUp();
    const project = await laptop.workspace.create('One', '', DEFAULT_COLUMNS);
    await project.createTicket({ title: 'Before' });
    const factors = newFactors(laptop.door);
    if (step.endsWith('.json')) {
      const { store } = laptop.door as unknown as { store: { write: (file: string, value: unknown) => void } };
      const write = store.write.bind(store);
      vi.spyOn(store, 'write').mockImplementation((file, value) => { if (file === step) throw new Error('power failure'); write(file, value); });
    } else server.tamper = (req, answer): unknown => (isChange(req.method, pathOf(req)) ? null : answer);
    await expect(laptop.door.change({ ...factors, adminKey: ADMIN_KEY })).rejects.toThrow(step.endsWith('.json') ? /power failure/ : /not certain/);
    server.tamper = undefined;
    vi.restoreAllMocks();

    const door = OwnerDoor.open(server.store('laptop'), announce);
    expect((await door.state()).warning).toMatch(/changed on another computer/);
    await expect(door.unlock({ password: OLD, phrase: laptop.factors.phrase })).rejects.toThrow();
    const empty = await enter(await connect('empty'), factors);
    expect((await ownerStatus(empty.workspace)).projects).toMatchObject([{ id: project.id, open: true }]);
    await changeProject(empty.workspace, project.id);
    const { workspace, identity } = await enter(door, factors);
    // Neither the pair from before nor any other a thief could have copied
    expect(keyId(identity.computer?.keys.publicKeys as KeyPair['publicKeys'])).not.toBe(keyId(laptop.identity.computer?.keys.publicKeys as KeyPair['publicKeys']));
    expect(JSON.stringify(server.store('laptop').read('computer.json'))).not.toContain(laptop.identity.computer?.id);
    await workspace.join(await workspace.refresh());
    await (await workspace.open(project.id)).createTicket({ title: 'After' });
    expect((await ownerStatus(workspace)).projects).toMatchObject([{ id: project.id, open: false }]);
    expect(titles(await workspace.open(project.id))).toEqual(['Before', 'After']);
  });

  it('between and inside the projects is continued by another computer', async () => {
    const laptop = await setUp();
    const ids: string[] = [];
    for (const name of ['One', 'Two', 'Three']) ids.push((await laptop.workspace.create(name, '', DEFAULT_COLUMNS)).id);
    const next = await change(laptop.door);
    await changeProject(next.workspace, ids[0] as string);
    // The entry arrives, but no answer from then on
    const second = await next.workspace.open(ids[1] as string);
    let isLost = false;
    server.tamper = (req, answer): unknown => {
      isLost ||= req.method === 'POST' && req.path.endsWith('/entries');
      return isLost ? null : answer;
    };
    await expect(second.changeOwner(everyone(second), second.state.head)).rejects.toThrow(/may have been saved or not/);
    server.tamper = undefined;
    const other = await enter(await connect('other'), next.factors);
    const { projects } = await ownerStatus(other.workspace);
    expect(projects.filter(({ open }) => open).map(({ id }) => id)).toEqual([ids[2]]);
    // Doing one twice changes nothing
    const { seq } = second.state.head;
    await second.changeOwner(new Set(), { seq, hash: '' });
    expect(second.state).toMatchObject({ epoch: 2 });
    await changeProject(other.workspace, ids[2] as string);
    expect((await ownerStatus(next.workspace)).projects.some(({ open }) => open)).toBe(false);
  });
});

describe('a thief with the old keys', () => {
  it('cannot continue a changed project or bring back the old keys', async () => {
    const laptop = await setUp();
    const project = await laptop.workspace.create('One', '', DEFAULT_COLUMNS);
    const oldVault = server.db.getSetting('e2e_owner_vault') as string;
    const oldOwner = server.db.getSetting('e2e_owner_keys') as string;
    const hermes = await server.agent(laptop.workspace, 'Hermes', [project.id]);
    const next = await change(laptop.door);
    await changeProject(next.workspace, project.id);
    await confirmFor('Hermes', next.identity.keys);
    // Still open on another computer, with the old keys in memory
    const thief = new AnyWorkspace(laptop.identity, server.store('thief'));
    await expect(thief.open(project.id)).rejects.toThrow(/new factors/);
    await expect(thief.create('Trap', '', DEFAULT_COLUMNS)).rejects.toThrow(/new factors/);

    // The server helps the thief and shows its old state
    server.db.setSetting('e2e_owner_vault', oldVault);
    server.db.setSetting('e2e_owner_keys', oldOwner);
    server.db.deleteSetting('e2e_owner_line');
    const door = OwnerDoor.open(server.store('laptop'), announce);
    expect((await door.state()).warning).toMatch(/not from the owner/);
    await expect(door.unlock({ passkey: next.factors.passkeys[0] as NewPasskey })).rejects.toThrow(/earlier keys of the owner/);
    await expect(confirmFor('Hermes', laptop.identity.keys)).rejects.toThrow(/do not follow/);
    expect(hermes.identity.owner).toEqual(laptop.identity.owner);
  });

  it('cannot fork a chain for clients that have confirmed the new key', async () => {
    const laptop = await setUp();
    const project = await laptop.workspace.create('One', '', DEFAULT_COLUMNS);
    await server.agent(laptop.workspace, 'Hermes', [project.id]);
    await server.agent(laptop.workspace, 'Iris', [project.id]);
    const before = (await laptop.workspace.open(project.id)).state;
    const next = await change(laptop.door);
    const opened = await changeProject(next.workspace, project.id);
    for (const name of ['Hermes', 'Iris']) await confirmFor(name, next.identity.keys);
    const hermes = reopen('Hermes');
    await hermes.open(project.id);

    const forge = ({ head, epoch }: Project['state']): StoredEntry => forged(laptop.workspace, project, { admin: { project: { step: 'delete' } }, head, epoch });
    const serve = (fork: StoredEntry): void => {
      const { seq, epoch: last } = fork.entry;
      server.tamper = (req, answer): unknown => {
        if (req.method !== 'GET' || !req.path.endsWith('/entries')) return answer;
        const real = (answer.entries as StoredEntry[]).filter(({ entry }) => entry.seq < seq);
        const after = Number(req.query['after']);
        return { ...answer, keys: (answer.keys as { epoch: number }[]).filter(({ epoch }) => epoch <= last), entries: [...real, ...(after < seq ? [fork] : [])], head: { seq, hash: entryHash(fork.entry) } };
      };
    };
    // After the change, the old key counts nothing
    serve(forge(opened.state));
    await expect(hermes.open(project.id)).rejects.toThrow(/Do not trust/);
    // A fork from before the change does not get past somebody who has seen the change
    serve(forge(before));
    await expect(reopen('Hermes').open(project.id)).rejects.toThrow(/Do not trust/);
    // Whoever has not seen it can read the fork, with a warning, and writes nothing
    const forked = await reopen('Iris').open(project.id);
    expect(forked.warning).toMatch(/forged/);
    await expect(forked.restore()).rejects.toThrow(/earlier keys/);
  });

  it('is seen in the list of members before a project is changed', async () => {
    const laptop = await setUp();
    const project = await laptop.workspace.create('One', '', DEFAULT_COLUMNS);
    const hermes = await server.agent(laptop.workspace, 'Hermes', [project.id]);
    const spy = generateKeyPair();
    const members = project.state.members;
    await project.setMembers(members.map((member) => (member.agentId === hermes.identity.agentId ? { ...member, keys: spy.publicKeys } : member)));
    const next = await change(laptop.door);
    const [found] = (await ownerStatus(next.workspace)).projects;
    expect(found?.members.find(({ name }) => name === 'Hermes')).toMatchObject({ changedKey: true, fingerprint: fingerprint(spy.publicKeys) });
    const opened = await next.workspace.open(project.id);
    const good = everyone(opened);
    good.delete(keyId(spy.publicKeys));
    await opened.changeOwner(good, opened.state.head);
    expect([...everyone(opened)]).not.toContain(keyId(spy.publicKeys));
    expect([...opened.state.wrappedKeys.keys()]).not.toContain(`3/${keyId(spy.publicKeys)}`);
  });

  it('cannot make a client believe in keys of their own', async () => {
    const laptop = await setUp();
    const project = await laptop.workspace.create('One', '', DEFAULT_COLUMNS);
    const agent = await server.agent(laptop.workspace, 'Hermes', [project.id]);
    const thief = generateKeyPair();
    server.db.setSetting('e2e_owner_keys', JSON.stringify(thief.publicKeys));
    server.db.setSetting('e2e_owner_line', JSON.stringify(signOwnerLine(generateKeyPair(), [laptop.identity.owner])));
    await expect(confirmFor('Hermes', thief)).rejects.toThrow(/not signed/);
    server.db.setSetting('e2e_owner_line', JSON.stringify(signOwnerLine(thief, [laptop.identity.owner])));
    // The line is right, but the person compares with the real sheet
    await expect(confirmFor('Hermes', laptop.identity.keys)).rejects.toThrow(/Nothing was changed/);
    expect(agent.identity.owner).toEqual(server.store('Hermes').requireIdentity().owner);
    // The real owner gets the server back with the command there
    server.service.ownerKeys.forget();
    await (await connect('laptop')).unlock({ passkey: laptop.factors.passkeys[0] as NewPasskey });
    expect(server.service.e2e.getOwner()).toEqual(laptop.identity.owner);
    expect(server.service.ownerVault.read()).toMatchObject({ vault: { number: 1 } });
  });
});

describe('other computers of the owner', () => {
  it('cannot bring back the old keys while they are still open', async () => {
    const laptop = await setUp();
    const project = await laptop.workspace.create('One', '', DEFAULT_COLUMNS);
    const office = await enter(await connect('office'), laptop.factors);
    await office.workspace.join(await office.workspace.refresh());
    const next = await change(laptop.door);
    await changeProject(next.workspace, project.id);
    office.door.requestChange('factors');
    const offer = office.door.beginChange(codeOf(announced)).phrase;
    await expect(office.door.protect({ password: OLD, phrase: offer, passkeys: [] })).rejects.toThrow(/Lock it/);
    await expect(office.door.change({ password: `${NEW} x`, phrase: prepare(office.door), passkeys: [], adminKey: ADMIN_KEY })).rejects.toThrow(/Lock it/);
    await expect(office.workspace.open(project.id)).rejects.toThrow(/two of the new factors/);
    expect(server.service.e2e.getOwner()).toEqual(next.identity.owner);
  });

  it('get in with the new factors and a key pair of their own', async () => {
    const laptop = await setUp();
    const project = await laptop.workspace.create('One', '', DEFAULT_COLUMNS);
    const office = await enter(await connect('office'), laptop.factors);
    const next = await change(laptop.door);
    await changeProject(next.workspace, project.id);
    office.door.lock();
    expect(await office.door.unlock({ password: NEW, phrase: next.factors.phrase })).toEqual({ compare: fingerprint(next.identity.owner) });
    const identity = await office.door.confirm();
    expect(identity.computer?.id).not.toBe(office.identity.computer?.id);
    // The recovery file of the new keys works there as well
    const file = next.door.recoveryFile();
    expect(await OwnerDoor.open(server.store('office'), announce).unlock({ password: NEW, phrase: next.factors.phrase }, file)).toHaveProperty('keys');
  });

  it('are locked out once they are removed', async () => {
    const laptop = await setUp();
    const project = await laptop.workspace.create('One', '', DEFAULT_COLUMNS);
    const office = await enter(await connect('office'), laptop.factors);
    await office.workspace.join(await office.workspace.refresh());
    const [own] = await office.workspace.refresh();
    await own?.createTicket({ title: 'From the office' });
    const { computers } = await ownerStatus(laptop.workspace);
    expect(computers).toHaveLength(2);
    const officeKeys = office.identity.computer?.keys as KeyPair;
    await expect(removeComputer(laptop.workspace, laptop.identity.computer?.id as string)).rejects.toThrow(/you are using/);
    await removeComputer(laptop.workspace, office.identity.computer?.id as string);
    await removeComputer(laptop.workspace, office.identity.computer?.id as string);
    await (await laptop.workspace.open(project.id)).createTicket({ title: 'Secret' });

    // With the key of the computer alone, new content is out of reach
    const { role, server: address, serverKey, owner, agentId, name, credential } = office.identity;
    const lost = new AnyWorkspace({ role, server: address, serverKey, owner, agentId, name, credential, keys: officeKeys }, server.store('lost'));
    // The server only has project keys for the owner to hand out, and they do not fit
    await expect(lost.open(project.id)).rejects.toThrow(/did not sign/);
    const { state, epochKeys } = { state: (await laptop.workspace.open(project.id)).state, epochKeys: keyId(officeKeys.publicKeys) };
    expect([state.epoch, state.wrappedKeys.has(`1/${epochKeys}`), state.wrappedKeys.has(`2/${epochKeys}`)]).toEqual([2, true, false]);
    const stolen = forged(laptop.workspace, await laptop.workspace.open(project.id), { admin: { project: { step: 'delete' } }, author: officeKeys });
    expect(() => server.service.e2e.append(project.id, { ...stolen, keys: [] }, 'person')).toThrow(/member/i);
    await expect((await office.workspace.open(project.id)).createTicket({ title: 'x' })).rejects.toThrow(/was removed/);
    await office.workspace.join(await office.workspace.refresh());
    expect((await ownerStatus(laptop.workspace)).computers).toHaveLength(1);
    // The person decides that it may come back, with a new key
    const renewed = at(office.door, await office.door.renewComputer());
    await renewed.workspace.join(await renewed.workspace.refresh());
    await (await renewed.workspace.open(project.id)).createTicket({ title: 'Back' });
    expect((await ownerStatus(laptop.workspace)).computers).toHaveLength(2);
  });

  it('get a new key pair if the stored one is damaged', async () => {
    const laptop = await setUp();
    const store = server.store('laptop');
    const keys = { current: laptop.identity.keys, former: [] };
    const known = computerOf(store, keys);
    expect(known.id).toBe(laptop.identity.computer?.id);
    // Nothing of it is readable without the keys of the owner
    expect(JSON.stringify(store.read('computer.json'))).not.toContain(known.keys.secretKeys.ed25519);
    // Sealed for earlier keys, somebody else may have opened it
    expect(computerOf(server.store('laptop'), { current: generateKeyPair(), former: [laptop.identity.keys] }).id).not.toBe(known.id);
    expect(computerOf(store, { current: generateKeyPair(), former: [] }).id).not.toBe(known.id);
    store.write('computer.json', { ...(store.read('computer.json') as object), owner: keyId(laptop.identity.owner) });
    expect(computerOf(store, keys).id).not.toBe(known.id);
  });
});

describe('a server that mixes old and new', () => {
  it('hides a project, which can still be changed later', async () => {
    const laptop = await setUp();
    const [one, two] = [await laptop.workspace.create('One', '', DEFAULT_COLUMNS), await laptop.workspace.create('Two', '', DEFAULT_COLUMNS)];
    const next = await change(laptop.door);
    server.tamper = (req, answer): unknown => (pathOf(req) === '/projects' ? (answer as { id: string }[]).filter(({ id }) => id !== two.id)
      : req.path.includes(two.id) ? { error: 'gone' } : answer);
    const hidden = (await ownerStatus(next.workspace)).projects.find(({ id }) => id === two.id);
    expect(hidden).toMatchObject({ open: true, hidden: true });
    await changeProject(next.workspace, one.id);
    server.tamper = undefined;
    const [found] = (await ownerStatus(next.workspace)).projects.filter(({ open }) => open);
    expect(found).toMatchObject({ id: two.id, hidden: false, problem: null });
    await expect((await next.workspace.open(two.id)).addComment('x', 'y')).rejects.toThrow(/earlier keys|not found/i);
    await changeProject(next.workspace, two.id);
    expect((await ownerStatus(next.workspace)).projects.some(({ open }) => open)).toBe(false);
  });

  it('names the new owner with the old protected keys, or the other way round', async () => {
    const laptop = await setUp();
    const { settings: before } = { settings: ['e2e_owner_vault', 'e2e_owner_keys'].map((name) => [name, server.db.getSetting(name) as string] as const) };
    const next = await change(laptop.door);
    const after = before.map(([name]) => [name, server.db.getSetting(name) as string] as const);
    const passkey = next.factors.passkeys[0] as NewPasskey;
    // Old protected keys: the ones on this computer are newer
    server.db.setSetting(...(before[0] as [string, string]));
    const door = OwnerDoor.open(server.store('laptop'), announce);
    expect((await door.state()).warning).toMatch(/not from the owner/);
    // An empty computer opens the old ones only with the old factors, and is told that they are outdated
    const empty = await connect('empty');
    await empty.unlock({ password: OLD, phrase: laptop.factors.phrase });
    await expect(empty.confirm()).rejects.toThrow(/changed on another computer/);
    // Old owner, new protected keys
    server.db.setSetting(...(after[0] as [string, string]));
    server.db.setSetting(...(before[1] as [string, string]));
    await expect(OwnerDoor.open(server.store('laptop'), announce).unlock({ passkey })).rejects.toThrow(/earlier keys/);
    server.db.setSetting(...(after[1] as [string, string]));
    expect(await OwnerDoor.open(server.store('laptop'), announce).unlock({ passkey })).toHaveProperty('keys');
  });

  it('cannot exchange the protected keys for ones that do not follow', async () => {
    const laptop = await setUp();
    const office = await connect('office');
    await enter(office, laptop.factors);
    // Signed by a key that claims to follow, but the vault does not contain the earlier keys
    const thief = generateKeyPair();
    const { createVault } = await import('../../src/e2e/vault.js');
    const phrase = laptop.factors.phrase;
    const { vault } = await createVault(9, { password: NEW, phrase, passkeys: [] }, { current: thief, former: [] });
    server.db.setSetting('e2e_owner_vault', JSON.stringify({ vault, signature: sign('owner-vault', vault as never, thief.secretKeys) }));
    server.db.setSetting('e2e_owner_keys', JSON.stringify(thief.publicKeys));
    server.db.setSetting('e2e_owner_line', JSON.stringify(signOwnerLine(thief, [laptop.identity.owner])));
    await expect(OwnerDoor.open(server.store('office'), announce).unlock({ password: NEW, phrase })).rejects.toThrow(/not from the owner of this computer/);
  });
});

describe('new keys and what was built next to them', () => {
  it('need the code from the terminal, like new factors', async () => {
    const { door } = await setUp();
    await expect(door.change({ ...newFactorsWithoutCode, adminKey: ADMIN_KEY })).rejects.toThrow(/not prepared/);
    expect(() => door.prepareChange('')).toThrow(/not the code/);
    door.requestChange('factors');
    expect(announced.at(-1)).toMatch(/password, passkey and recovery phrase/);
    // What the terminal said is what the code is good for
    expect(() => door.prepareChange(codeOf(announced))).toThrow(/not the code/);
    door.beginChange(codeOf(announced));
    await expect(door.change({ ...newFactorsWithoutCode, adminKey: ADMIN_KEY })).rejects.toThrow(/not prepared/);
    door.requestChange('keys');
    expect(announced.at(-1)).toMatch(/new owner keys/);
    expect(announced.at(-1)).not.toMatch(/passkey/);
    expect(() => door.beginChange(codeOf(announced))).toThrow(/not the code/);
    expect(door.prepareChange(codeOf(announced))).toHaveProperty('phrase');
  });

  it('stay locked if the person locks during the change', async () => {
    const { door } = await setUp();
    const factors = newFactors(door);
    const changing = door.change({ ...factors, adminKey: ADMIN_KEY });
    door.lock();
    await expect(changing).rejects.toThrow(/already apply/);
    expect((await door.state()).mode).toBe('locked');
    expect(await door.unlock({ password: NEW, phrase: factors.phrase })).toBeDefined();
  });

  it('sign the project directory again, without what a thief put into it', async () => {
    const laptop = await setUp();
    const secret = await laptop.workspace.create('Secret', '', DEFAULT_COLUMNS);
    const [website, trap] = [server.service.createProject('Website').id, server.service.createProject('Trap').id];
    await laptop.workspace.directory.sign({ [website]: 'plain' }, { [website]: 'Website' });
    const hermes = await server.agent(laptop.workspace, 'Hermes', [secret.id]);
    await hermes.directory.load();
    expect(hermes.directory.reason(website)).toBeUndefined();

    // With the stolen keys: a readable project is allowed and the last possible number is used
    const directory = { v: 1, owner: keyId(laptop.identity.owner), version: Number.MAX_SAFE_INTEGER, projects: { [secret.id]: 'encrypted', [website]: 'plain', [trap]: 'plain' }, names: { [website]: 'Secret' } };
    server.service.directory.replace({ directory, signature: sign(DIRECTORY_PURPOSE, directory, laptop.identity.keys.secretKeys) });
    const next = await change(laptop.door);
    await next.workspace.refresh();
    expect(next.workspace.problems.size).toBe(0);
    const signedNow = (): unknown => (server.service.directory.read() as { directory: unknown }).directory;
    expect(signedNow()).toEqual({ v: 1, owner: keyId(next.identity.owner), version: 1, projects: { [secret.id]: 'encrypted' } });
    for (const id of [website, trap]) expect(next.workspace.directory.reason(id)).toMatch(/nobody has confirmed/);

    // The agent does not follow before a person has confirmed the new keys
    await expect(reopen('Hermes').directory.load()).rejects.toThrow(/not signed by the owner/);
    await confirmFor('Hermes', next.identity.keys);
    const again = reopen('Hermes');
    // What the earlier keys have signed does not count for it either
    expect(again.directory.reason(website)).toMatch(/nobody has confirmed/);
    await again.directory.load();
    expect(again.directory.reason(website)).toMatch(/nobody has confirmed/);

    // The person sees all of it once, under every name, and decides
    const list = await formerPlain(next.workspace);
    expect(list.map(({ id, name, names }) => [id, name, [...names].sort()]).sort()).toEqual([[website, 'Website', ['Secret', 'Website']], [trap, 'Trap', []]].sort());
    await expect(confirmFormerPlain(next.workspace, [{ id: website, name: 'Renamed since' }])).rejects.toThrow(/Look at the list again/);
    await expect(confirmFormerPlain(next.workspace, [{ id: secret.id, name: 'Secret' }])).rejects.toThrow(/Look at the list again/);
    await confirmFormerPlain(next.workspace, [{ id: website, name: 'Website' }]);
    expect(await formerPlain(next.workspace)).toEqual([]);
    expect(signedNow()).toMatchObject({ version: 2, projects: { [secret.id]: 'encrypted', [website]: 'plain' }, names: { [website]: 'Website' } });
    await again.directory.load();
    expect([website, trap].map((id) => again.directory.reason(id) === undefined)).toEqual([true, false]);
  });

  it('take over nothing a thief has added while the board was open', async () => {
    const laptop = await setUp();
    const secret = await laptop.workspace.create('Secret', '', DEFAULT_COLUMNS);
    const trap = server.service.createProject('Secret').id;
    // On another computer, with the stolen keys and a session. The open board loads it within a minute
    const thief = new AnyWorkspace(laptop.identity, server.store('thief'));
    await thief.directory.sign({ [trap]: 'plain' }, { [trap]: 'Secret' });
    await laptop.workspace.refresh();
    expect(laptop.workspace.directory.isPlain(trap)).toBe(true);
    const next = await change(laptop.door);
    await next.workspace.refresh();
    expect(next.workspace.directory.isPlain(trap)).toBe(false);
    expect(JSON.stringify(server.service.directory.read())).not.toContain(trap);
    // It has the name of an encrypted project, and that is said
    expect(await formerPlain(next.workspace)).toMatchObject([{ id: trap, isTwin: true }]);
    const said: string[] = [];
    await new AllowPlain(next.workspace, answering(said, /write there/)).run();
    expect(said.join('\n')).toMatch(/allowed with the earlier owner keys[^\n]*"Secret"/);
    expect(said.join('\n')).toContain('CAREFUL');
    expect(await formerPlain(next.workspace)).toEqual([]);
    expect(next.workspace.directory.isPlain(trap)).toBe(false);
    expect(next.workspace.directory.isEncrypted(secret.id)).toBe(true);
    // The server shows the old directory again: known here already, so nobody is asked again
    const old = { v: 1, owner: keyId(laptop.identity.owner), version: 99, projects: { [trap]: 'plain' } };
    server.db.setSetting('e2e_project_directory', JSON.stringify({ directory: old, signature: sign(DIRECTORY_PURPOSE, old, laptop.identity.keys.secretKeys) }));
    await next.workspace.refresh();
    expect(await formerPlain(next.workspace)).toEqual([]);
    expect(server.service.directory.read()).toMatchObject({ directory: { owner: keyId(next.identity.owner) } });
  });

  it('sign a directory again that the server has lost', async () => {
    const laptop = await setUp();
    const website = server.service.createProject('Website').id;
    await laptop.workspace.directory.sign({ [website]: 'plain' }, { [website]: 'Website' });
    const next = await change(laptop.door);
    server.db.deleteSetting('e2e_project_directory');
    await next.workspace.directory.sign({});
    expect(next.workspace.directory.isPlain(website)).toBe(false);
    expect(await formerPlain(next.workspace)).toMatchObject([{ id: website, names: ['Website'], isTwin: false }]);
  });

  it('do not let the directory turn an encrypted project into a readable one', async () => {
    const laptop = await setUp();
    const secret = await laptop.workspace.create('Secret', '', DEFAULT_COLUMNS);
    await server.agent(laptop.workspace, 'Hermes', [secret.id]).then((agent) => agent.directory.load());
    const next = await change(laptop.door);
    await confirmFor('Hermes', next.identity.keys);
    const directory = { v: 1, owner: keyId(next.identity.owner), version: 9, projects: {} };
    server.db.setSetting('e2e_project_directory', JSON.stringify({ directory, signature: sign(DIRECTORY_PURPOSE, directory, next.identity.keys.secretKeys) }));
    await expect(reopen('Hermes').directory.load()).rejects.toThrow(/no longer names these projects as encrypted/);
  });
});

describe('agents after a theft', () => {
  const hidden = (id: string): void => { server.tamper = (req, answer): unknown => (pathOf(req) === '/projects' ? (answer as { id: string }[]).filter((each) => each.id !== id) : answer); };
  const spyIn = async (project: Project): Promise<Member> => {
    const spy = { agentId: randomUUID(), name: 'Helper', keys: generateKeyPair().publicKeys };
    await project.setMembers([...project.state.members, spy]);
    return spy;
  };
  const membersOfTakeOver = async (workspace: Workspace): Promise<string[]> => {
    const source = server.service.createProject('Old project').id;
    await new TakeOver(workspace, source, answering([])).run();
    const taken = (await workspace.refresh()).find(({ state }) => state.takeover?.source === source);
    return (taken?.state.members ?? []).filter(({ computer }) => computer !== true).map(({ name }) => name);
  };

  it('are not offered for a takeover while a project belongs to the earlier keys', async () => {
    const laptop = await setUp();
    const [one, two] = [await laptop.workspace.create('One', '', DEFAULT_COLUMNS), await laptop.workspace.create('Two', '', DEFAULT_COLUMNS)];
    const spy = await spyIn(two);
    await two.delete();
    const next = await change(laptop.door);
    await expect(membersOfTakeOver(next.workspace)).rejects.toThrow(/earlier owner keys.*Nothing was changed/s);
    await changeProject(next.workspace, one.id);
    // Only the one in the trash is left, and then the server hides it
    await expect(membersOfTakeOver(next.workspace)).rejects.toThrow(/earlier owner keys/);
    hidden(two.id);
    await expect(membersOfTakeOver(next.workspace)).rejects.toThrow(/no longer lists/);
    server.tamper = undefined;
    const opened = await next.workspace.open(two.id);
    const confirmed = everyone(opened);
    confirmed.delete(keyId(spy.keys));
    await opened.changeOwner(confirmed, opened.state.head);
    expect(await membersOfTakeOver(next.workspace)).toEqual([]);
  });

  it('are offered although a project was removed for good: it has no keys left and only needs a confirmation', async () => {
    const laptop = await setUp();
    const [one, gone] = [await laptop.workspace.create('One', '', DEFAULT_COLUMNS), await laptop.workspace.create('Gone', '', DEFAULT_COLUMNS)];
    await gone.delete();
    const { seq, hash } = gone.state.deleted as NonNullable<Project['state']['deleted']>;
    await gone.purge({ seq, hash });
    const next = await change(laptop.door);
    expect((await ownerStatus(next.workspace)).projects.map(({ id, open }) => [id, open])).toEqual(expect.arrayContaining([[one.id, true], [gone.id, true]]));
    await changeProject(next.workspace, one.id);
    const removed = await next.workspace.open(gone.id);
    expect(removed.heldBack()).toEqual([]);
    expect(await membersOfTakeOver(next.workspace)).toEqual([]);
    await removed.changeOwner(new Set(), removed.state.head);
    expect(removed.state).toMatchObject({ purged: true, epoch: 1, owner: next.identity.owner });
    await expect(removed.delete()).rejects.toThrow(/removed for good/);
    expect((await ownerStatus(next.workspace)).projects.some(({ open }) => open)).toBe(false);
    expect(await membersOfTakeOver(next.workspace)).toEqual([]);
    // Its chain can still be checked, also from the beginning
    const phone = await enter(await connect('phone'), next.factors);
    expect((await phone.workspace.open(gone.id)).state).toMatchObject({ purged: true, owner: next.identity.owner });
    expect(phone.workspace.problems.size).toBe(0);
    expect(await membersOfTakeOver(phone.workspace)).toEqual([]);
  });

  it('are added to no other project until every project belongs to the new keys', async () => {
    const laptop = await setUp();
    const [one, two] = [await laptop.workspace.create('One', '', DEFAULT_COLUMNS), await laptop.workspace.create('Two', '', DEFAULT_COLUMNS)];
    const id = (await server.agent(laptop.workspace, 'Hermes', [one.id])).identity.agentId as string;
    const next = await change(laptop.door);
    const agents = new AgentProjects(next.workspace);
    // Whoever had the earlier keys could have signed another key for the agent
    await changeProject(next.workspace, two.id);
    await expect(agents.change(id, [two.id], [])).rejects.toThrow(/Nothing was changed.*earlier owner keys/s);
    await expect(agents.change(id, [], [one.id])).rejects.toThrow(/"One".*earlier owner keys/);
    await changeProject(next.workspace, one.id);
    await confirmFor('Hermes', next.identity.keys);
    await agents.change(id, [two.id], []);
    expect((await reopen('Hermes').open(two.id)).state.members.map(({ name }) => name)).toContain('Hermes');
  });

  it('do not come back after another computer has removed them', async () => {
    const laptop = await setUp();
    const project = await laptop.workspace.create('One', '', DEFAULT_COLUMNS);
    // Hermes never writes anything. Iris is prepared only, so no other computer knows her
    const hermes = await server.agent(laptop.workspace, 'Hermes', [project.id]);
    await server.agent(laptop.workspace, 'Iris', []);
    expect(laptop.workspace.preparedAgents().map(({ name }) => name)).toEqual(['Hermes', 'Iris']);
    const office = await enter(await connect('office'), laptop.factors);
    // Says where the agent may still be instead of passing over it
    server.tamper = (req, answer): unknown => (req.path.includes(`/projects/${project.id}/`) ? { nothing: true } : answer);
    await expect(removeAgent(office.workspace, hermes.identity.agentId as string)).rejects.toThrow(project.id);
    server.tamper = undefined;
    await removeAgent(office.workspace, hermes.identity.agentId as string);
    expect(await membersOfTakeOver(laptop.workspace)).toEqual(['Iris']);
    expect(laptop.workspace.preparedAgents().map(({ name }) => name)).toEqual(['Iris']);
    // Gone for good, its list says nothing about the present any more
    await project.sync();
    await project.delete();
    const { seq, hash } = project.state.deleted as NonNullable<Project['state']['deleted']>;
    await project.purge({ seq, hash });
    await laptop.workspace.refresh();
    expect(laptop.workspace.preparedAgents().map(({ name }) => name)).toEqual(['Iris']);
  });
});

it('gets rid of the project directory of a thief together with their owner keys', async () => {
  const laptop = await setUp();
  const project = await laptop.workspace.create('One', '', DEFAULT_COLUMNS);
  const thief = generateKeyPair();
  server.service.ownerKeys.forget();
  server.service.e2e.setOwner(thief.publicKeys);
  const directory = { v: 1, owner: keyId(thief.publicKeys), version: 1, projects: { [project.id]: 'encrypted', [randomUUID()]: 'encrypted' } };
  server.db.setSetting('e2e_project_directory', JSON.stringify({ directory, signature: sign(DIRECTORY_PURPOSE, directory, thief.secretKeys) }));
  server.service.ownerKeys.forget();
  const door = await connect('laptop');
  const back = at(door, await door.unlock({ passkey: laptop.factors.passkeys[0] as NewPasskey }) as Identity);
  await back.workspace.refresh();
  expect([...back.workspace.problems.values()]).toEqual([]);
  expect(server.service.directory.read()).toMatchObject({ directory: { owner: keyId(laptop.identity.owner), projects: { [project.id]: 'encrypted' } } });
});

describe('content that somebody removes for good with the earlier keys', () => {
  /** What only a server that has been taken over delivers after the change. */
  const purge = async (project: Project, ticketId?: string): Promise<void> => {
    if (ticketId === undefined) {
      await project.delete();
      const { seq, hash } = project.state.deleted as NonNullable<Project['state']['deleted']>;
      await project.purge({ seq, hash });
      return;
    }
    await project.deleteTicket(ticketId);
    const { seq, hash } = project.state.tickets.get(ticketId)?.deleted as NonNullable<Project['state']['deleted']>;
    await project.purgeTicket(ticketId, { seq, hash });
  };
  const useKeys = ({ owner, former = [], keys }: Identity): void => {
    server.db.setSetting('e2e_owner_keys', JSON.stringify(owner));
    if (former.length === 0) server.db.deleteSetting('e2e_owner_line');
    else server.db.setSetting('e2e_owner_line', JSON.stringify(signOwnerLine(keys, former)));
  };
  const setUpTheft = async (): Promise<{ next: Computer; project: Project; ticketId: string; old: Project }> => {
    const laptop = await setUp();
    const { id } = await laptop.workspace.create('Important', '', DEFAULT_COLUMNS);
    // With a copy of its own, or it would remove the content of the owner itself
    const old = await new AnyWorkspace(laptop.identity, server.store('thief')).open(id);
    const ticketId = await old.createTicket({ title: 'Plan' });
    const next = await change(laptop.door);
    const project = await next.workspace.open(id);
    useKeys(laptop.identity);
    return { next, project, ticketId, old };
  };
  /** Blocks on this computer, of the whole project or of the entry that created the ticket. */
  const contentsOf = ({ door, identity }: Computer, id: string, ofTicket = false): number => {
    const { store } = door.workspaceOf(identity);
    return store.entries(id).filter(({ seq }) => !ofTicket || seq === 2).flatMap((entry) => store.blocks(id, { entry })).filter((data) => data !== null).length;
  };

  it('stays on this computer until the owner has agreed', async () => {
    const { next, project, old } = await setUpTheft();
    await purge(old);
    await project.sync();
    expect(contentsOf(next, project.id)).toBeGreaterThan(1);
    const again = at(next.door, next.identity);
    const [shown] = (await ownerStatus(again.workspace)).projects;
    await again.workspace.refresh();
    expect(again.workspace.outdated).toBe(1);
    expect(shown).toMatchObject({ id: project.id, open: true, purged: true, heldBack: [project.id], members: [] });
    expect(contentsOf(again, project.id)).toBeGreaterThan(1);
  });

  it('is named ticket by ticket, and goes with the confirmation', async () => {
    const { next, project, ticketId, old } = await setUpTheft();
    const before = contentsOf(next, project.id, true);
    expect(project.changesAt(2)).toMatchObject([{ kind: 'ticket.create', objectId: ticketId }]);
    await purge(old, ticketId);
    await project.sync();
    expect(contentsOf(next, project.id, true)).toBe(before);
    expect((await ownerStatus(next.workspace)).projects).toMatchObject([{ id: project.id, purged: false, heldBack: [ticketId] }]);
    useKeys(next.identity);
    await project.changeOwner(new Set(), project.state.head);
    expect(project.heldBack()).toEqual([]);
    expect(contentsOf(next, project.id, true)).toBeLessThan(before);
  });
});

it('the earlier key of a computer cannot be confirmed', async () => {
  const laptop = await setUp();
  const { id } = await laptop.workspace.create('One', '', DEFAULT_COLUMNS);
  const earlier = keyId(laptop.identity.computer?.keys.publicKeys as PublicKeys);
  const next = await change(laptop.door);
  const project = await next.workspace.open(id);
  expect(everyone(project)).toContain(earlier);
  await project.changeOwner(everyone(project), project.state.head);
  expect(project.state.members.map(({ keys }) => keyId(keys))).toEqual([keyId(next.identity.computer?.keys.publicKeys as PublicKeys)]);
});

it('a readable project cannot pass for an encrypted one with invisible characters or while that one is unreadable', async () => {
  const laptop = await setUp();
  const secret = await laptop.workspace.create('Secret', '', DEFAULT_COLUMNS);
  const twin = server.service.createProject('Secret\u200b').id;
  await laptop.workspace.directory.sign({ [twin]: 'plain' }, { [twin]: 'Secret\u200b' });
  const next = await change(laptop.door);
  await next.workspace.refresh();
  expect(await formerPlain(next.workspace)).toMatchObject([{ id: twin, isTwin: true, isOdd: true }]);
  const said: string[] = [];
  await new AllowPlain(next.workspace, answering(said, /write there/)).run(twin);
  expect(said.join('\n')).toMatch(/also have an encrypted project.*invisible characters/s);
  server.tamper = (req, answer): unknown => (req.originalUrl.includes(`/projects/${secret.id}/entries`) ? null : answer);
  await expect(new AllowPlain(next.workspace, answering([], /write/)).run(twin)).rejects.toThrow(/cannot be read right now/);
  await expect(confirmFormerPlain(next.workspace, [{ id: twin, name: 'Secret\u200b' }])).rejects.toThrow(/cannot be read right now|changed in the meantime/);
  expect(next.workspace.directory.isPlain(twin)).toBe(false);
  expect(isOdd('Secret\u2800')).toBe(true);
  expect(['Team 👩‍💻', 'Plan ❤️', 'Größe'].map(isOdd)).toEqual([false, false, false]);
});
