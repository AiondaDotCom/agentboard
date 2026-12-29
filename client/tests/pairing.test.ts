import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_COLUMNS } from '../../src/types.js';
import { fingerprint, generateKeyPair, keyId } from '../../src/e2e/keys.js';
import { signOwnerLine } from '../../src/e2e/owner-change.js';
import { newPairingNonce, parsePairingCode, formatPairingCode, newPairingSecret, pairingCommitment, pairingProof } from '../../src/e2e/pairing.js';
import { removeAgent } from '../src/owner-projects.js';
import { Invitation, pairAgent, type PairingRequest } from '../src/pairing.js';
import { format } from '../src/message.js';
import { Workspace, type Project } from '../src/project.js';
import { defaultDirectory } from '../src/store.js';
import { TestServer } from './server.js';

let server: TestServer;
let owner: Workspace;
let project: Project;
let invitation: Invitation;

beforeEach(async () => {
  server = await new TestServer().start();
  owner = await server.owner();
  project = await owner.create('Secret', '', DEFAULT_COLUMNS);
  invitation = new Invitation(owner, { name: 'Hermes' }, [project.id]);
  await invitation.start();
});
afterEach(async () => { vi.restoreAllMocks(); await server.stop(); });

const pair = (name: string, code = invitation.code): { done: Promise<unknown>; shown: string[] } => {
  const shown: string[] = [];
  const done = pairAgent(server.store(name), code, (text) => { shown.push(text); }, 10);
  done.catch(() => undefined);
  return { done, shown };
};
const request = async (): Promise<PairingRequest> => {
  for (;;) {
    const found = await invitation.check();
    if (found !== null) return found;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};
const isStatus = (path: string): boolean => /\/pairings\/[^/]+$/.test(path);

describe('pairing', () => {
  it('ends with a key nobody else has seen', async () => {
    expect(await invitation.check()).toBeNull();
    await expect(invitation.approve()).rejects.toThrow(/not ready/);
    const { done, shown } = pair('Hermes');
    const { number, host } = await request();
    await expect.poll(() => shown).toEqual([`Waiting for approval, number ${number.slice(0, 3)} ${number.slice(3)}`]);
    expect(host).not.toBe('');
    await invitation.approve();
    expect(await done).toMatchObject({ role: 'agent', name: 'Hermes' });
    expect(server.store('Hermes').read('pairing.json')).toBeUndefined();
    await expect(invitation.approve()).rejects.toThrow(/used or has expired/);
    // The same code again: used up
    await expect(pair('Second').done).rejects.toThrow();
  });

  it('continues after an interruption with the same keys', async () => {
    const { shown } = pair('Hermes');
    const { fingerprint } = await request();
    await expect.poll(() => shown).toHaveLength(1);
    const again = pair('Hermes');
    expect((await request()).fingerprint).toBe(fingerprint);
    await invitation.approve();
    expect(await again.done).toMatchObject({ name: 'Hermes' });
  });

  it('keeps the agent when it is set up again on another computer', async () => {
    const first = await server.agent(owner, 'Iris', [project.id]);
    const member = project.state.list?.members[0];
    invitation = new Invitation(owner, { id: first.identity.agentId as string, name: 'Iris' }, [project.id]);
    await invitation.start();
    const { done } = pair('Iris-new');
    await request();
    await invitation.approve();
    expect(await done).toMatchObject({ agentId: first.identity.agentId });
    await project.sync();
    expect(project.state.list?.members).toHaveLength(1);
    expect(project.state.list?.members[0]?.keys).not.toEqual(member?.keys);
    expect(project.state.epoch).toBe(2);
  });

  it('takes an agent that exists on the server with its id, also without a project', async () => {
    const { id, apiKey } = server.service.createAgent('Old one');
    invitation = new Invitation(owner, { id, name: 'Old one' }, []);
    await invitation.start();
    const { done } = pair('Old one');
    await request();
    // Until the approval its key works as before
    expect(server.service.getAgentByApiKey(apiKey)?.id).toBe(id);
    await invitation.approve();
    expect(await done).toMatchObject({ agentId: id, name: 'Old one' });
    expect(server.service.getAgentByApiKey(apiKey)).toBeUndefined();
    expect(owner.prepared.list()).toMatchObject([{ agentId: id, name: 'Old one' }]);
    expect(project.state.list?.members).toEqual([]);
    // Only what the owner signed counts, also in the own file
    const file = server.store('owner');
    const [stored] = file.read('prepared-agents.json') as { keys: unknown; approval: object }[];
    for (const forged of [{ ...stored, keys: generateKeyPair().publicKeys }, { ...stored, approval: { ...stored?.approval, name: 'Other' } }]) {
      file.write('prepared-agents.json', [forged]);
      expect(new Workspace(owner.identity, file).prepared.list()).toEqual([]);
    }
  });

  it('Server versteckt ein Projekt vor einem weiteren Rechner: removing and pairing again name it, because the old key may stay a member', async () => {
    const hidden = await owner.create('Hidden', '', DEFAULT_COLUMNS);
    const iris = await server.agent(owner, 'Iris', [project.id, hidden.id]);
    const id = iris.identity.agentId as string;
    const office = new Workspace(owner.identity, server.store('office'));
    server.tamper = (req, answer): unknown => {
      if (req.path.includes(hidden.id)) return { nothing: true };
      return req.method === 'GET' && req.originalUrl === '/api/e2e/projects' ? (answer as { id: string }[]).filter((each) => each.id !== hidden.id) : answer;
    };
    expect((await office.refresh()).map((each) => each.id)).toEqual([project.id]);
    const again = new Invitation(office, { id, name: 'Iris' }, []);
    await again.start();
    expect(again.notes.map(format)).toEqual([expect.stringContaining(hidden.id)]);
    const fresh = new Invitation(office, { name: 'New one' }, []);
    await fresh.start();
    expect(fresh.notes).toEqual([]);
    await expect(removeAgent(office, id)).rejects.toThrow(new RegExp(`may still have access.*${hidden.id}`, 's'));
    await project.sync();
    expect(project.state.list?.members).toEqual([]);
  });

  it('Server fällt mitten in der Freigabe aus: says in which projects the old key is left, and gives out no new one', async () => {
    const other = await owner.create('Other', '', DEFAULT_COLUMNS);
    const first = await server.agent(owner, 'Iris', [project.id, other.id]);
    invitation = new Invitation(owner, { id: first.identity.agentId as string, name: 'Iris' }, []);
    await invitation.start();
    const { done } = pair('Iris-new');
    await request();
    vi.spyOn(await owner.open(other.id), 'changeMembers').mockRejectedValue(new Error('Broken'));
    await expect(invitation.approve()).rejects.toThrow(new RegExp(`not allowed.*${other.id} \\(Broken\\)`));
    await expect(done).rejects.toThrow();
  });

  it('Mitglieder gleichzeitig am zweiten Rechner geändert: approving and removing go on with the new list', async () => {
    const iris = await server.agent(owner, 'Iris', [project.id]);
    const max = await server.agent(owner, 'Max', [project.id]);
    const office = await new Workspace(owner.identity, server.store('office')).open(project.id);
    /** Right after this computer has looked at the members. */
    const meanwhile = (work: () => Promise<void>): void => {
      const setMembers = project.setMembers.bind(project);
      vi.spyOn(project, 'setMembers').mockImplementationOnce(async (members) => { await work(); return setMembers(members); });
    };
    const names = (): string[] | undefined => project.state.list?.members.map(({ name }) => name).sort();
    const { done } = pair('Hermes');
    await request();
    meanwhile(() => office.changeMembers((members) => members.filter(({ name }) => name !== 'Iris')));
    await invitation.approve();
    expect(await done).toMatchObject({ name: 'Hermes' });
    expect(names()).toEqual(['Hermes', 'Max']);
    meanwhile(() => office.changeMembers((members) => [...members, { agentId: 'agent-zoe', name: 'Zoe', keys: generateKeyPair().publicKeys }]));
    await removeAgent(owner, max.identity.agentId as string);
    expect(names()).toEqual(['Hermes', 'Zoe']);
    await expect(iris.open(project.id)).rejects.toThrow();
  });

  it('replaces the key everywhere when an agent is paired again', async () => {
    const other = await owner.create('Other', '', DEFAULT_COLUMNS);
    const first = await server.agent(owner, 'Iris', [project.id, other.id]);
    invitation = new Invitation(owner, { id: first.identity.agentId as string, name: 'Iris' }, []);
    await invitation.start();
    pair('Iris-new');
    await request();
    await invitation.approve();
    const [now] = owner.prepared.list();
    for (const each of [project, other]) {
      await each.sync();
      expect(each.state.list?.members).toEqual([now]);
    }
  });

  it('Projekt gerade nicht lesbar: no new key is given out while the old one could stay a member there', async () => {
    const other = await owner.create('Other', '', DEFAULT_COLUMNS);
    const first = await server.agent(owner, 'Iris', [project.id, other.id]);
    const again = (projects: string[] = []): Invitation => new Invitation(owner, { id: first.identity.agentId as string, name: 'Iris' }, projects);
    const broken = (req: { path: string }, answer: unknown): unknown => (req.path.includes(`/projects/${other.id}/`) ? { nothing: true } : answer);
    server.tamper = broken;
    await expect(again().start()).rejects.toThrow(/could keep its old key/);
    // A new agent has no old key. Only its own projects count
    await new Invitation(owner, { name: 'New one' }, [project.id]).start();
    await expect(new Invitation(owner, { name: 'Another' }, [other.id]).start()).rejects.toThrow(/cannot become a member/);
    server.tamper = undefined;
    invitation = again();
    await invitation.start();
    expect(invitation.notes).toEqual([]);
    const { done } = pair('Iris-new');
    await request();
    server.tamper = broken;
    await expect(invitation.approve()).rejects.toThrow(/could keep its old key/);
    expect(owner.prepared.list()).toMatchObject([{ keys: first.identity.keys.publicKeys }]);
    // The same code still works afterwards
    server.tamper = undefined;
    await invitation.approve();
    await done;
    await other.sync();
    expect(other.state.list?.members).toEqual(owner.prepared.list());
  });

  it('refuses when the server answers with another agent or another name', async () => {
    const [one, two] = ['One', 'Two'].map((name) => server.service.createAgent(name).id);
    server.tamper = (req, answer): unknown => (req.method === 'POST' && req.path.endsWith('/pairings') ? { ...answer as object, agentId: two } : answer);
    await expect(new Invitation(owner, { id: one as string, name: 'One' }, []).start()).rejects.toThrow(/another agent/);
    server.tamper = undefined;
    const iris = await server.agent(owner, 'Iris', [project.id]);
    await expect(new Invitation(owner, { id: iris.identity.agentId as string, name: 'Two' }, []).start()).rejects.toThrow(/approved it as "Iris"/);
  });

  it('refuses somebody without the whole code', async () => {
    const parsed = parsePairingCode(invitation.code);
    pair('Thief', formatPairingCode({ ...parsed, secret: newPairingSecret() }));
    await expect(request()).rejects.toThrow(/Someone without the code/);
    await expect(invitation.check()).rejects.toThrow(/used or has expired/);
    expect(project.state.list?.members).toEqual([]);
  });

  it('refuses when the server exchanges keys or values', async () => {
    pair('Hermes');
    await request();
    const { publicKeys } = generateKeyPair();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    server.tamper = (req, answer: any): unknown => { if (isStatus(req.path)) answer.request.keys = publicKeys; return answer; };
    await expect(invitation.approve()).rejects.toThrow(/exchanged/);
    expect(project.state.list?.members).toEqual([]);
  });

  it('does not let the first message be exchanged after the owner has answered', async () => {
    // Knows the whole code and controls the server: searches for a nonce with the number the agent shows
    const { pairingId, secret } = parsePairingCode(invitation.code);
    pair('Hermes');
    let answered = false;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    server.tamper = (req, answer: any): unknown => {
      if (!isStatus(req.path) || req.headers.cookie === undefined || answer.request === null) return answer;
      if (answered) {
        const nonce = newPairingNonce();
        const commitment = pairingCommitment(pairingId, answer.request.keys, nonce);
        return { ...answer, agentNonce: nonce, request: { ...answer.request, commitment, proof: pairingProof(secret, pairingId, answer.request.keys, commitment) } };
      }
      answered = true;
      return { ...answer, agentNonce: null };
    };
    await expect(request()).rejects.toThrow(/exchanged/);
    await expect(invitation.approve()).rejects.toThrow();
    expect(project.state.list?.members).toEqual([]);
  });

  it('refuses an agent id that is none', async () => {
    server.tamper = (req, answer): unknown => (req.path.endsWith('/pairings') ? { ...answer as object, agentId: '../../projects/x' } : answer);
    await expect(new Invitation(owner, { name: 'Other' }, [project.id]).start()).rejects.toThrow(/invalid id/);
  });

  it('refuses a random value that does not fit the first message', async () => {
    pair('Hermes');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    server.tamper = (req, answer: any): unknown => { if (isStatus(req.path) && answer.agentNonce !== null) answer.agentNonce = newPairingNonce(); return answer; };
    await expect(request()).rejects.toThrow(/did not keep to its first message/);
  });

  it('shows different numbers when the server answers for the owner', async () => {
    const forged = newPairingNonce();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    server.tamper = (req, answer: any): unknown => { if (isStatus(req.path) && req.headers.cookie === undefined && answer.ownerNonce !== null) answer.ownerNonce = forged; return answer; };
    const { shown } = pair('Hermes');
    const { number } = await request();
    await expect.poll(() => shown).toHaveLength(1);
    expect(shown[0]?.replace(/\D/g, '')).not.toBe(number);
  });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  it.each<[string, (answer: any) => void, RegExp]>([
    ['another owner', (answer): void => { answer.owner = generateKeyPair().publicKeys; }, /another owner/],
    ['a changed approval', (answer): void => { if (answer.approval !== null) answer.approval.approval.agentId = 'agent-other'; }, /not signed by the owner/],
    ['an approval for somebody else', (answer): void => { if (answer.approval !== null) answer.approval.approval.agent = 'x'; }, /not signed by the owner/],
    ['a second answer', (answer): void => { if (answer.approval !== null) answer.ownerNonce = newPairingNonce(); }, /exchanged/],
  ])('leaves the agent without setup after %s', async (_name, change, reason) => {
    server.tamper = (req, answer): unknown => { if (isStatus(req.path) && req.headers.cookie === undefined) change(answer); return answer; };
    const { done } = pair('Hermes');
    if (!reason.test('another owner')) {
      await request();
      await invitation.approve();
    }
    await expect(done).rejects.toThrow(reason);
    expect(server.store('Hermes').identity()).toBeUndefined();
  });

  it('refuses to give a new agent the id of a member', async () => {
    const { identity } = await server.agent(owner, 'Iris', [project.id]);
    server.tamper = (req, answer): unknown => (req.path.endsWith('/pairings') ? { ...answer as object, agentId: identity.agentId } : answer);
    await expect(new Invitation(owner, { name: 'Other' }, [project.id]).start()).rejects.toThrow(/id of another one/);
  });

  it('never moves a set up computer to another owner', async () => {
    await expect(pair('owner').done).rejects.toThrow(/already set up/);
    await server.agent(owner, 'Iris', [project.id]);
    const parsed = parsePairingCode(invitation.code);
    await expect(pair('Iris', formatPairingCode({ ...parsed, owner: 'a'.repeat(64) })).done).rejects.toThrow(/other owner keys/);
    // The code names other keys than the server
    await expect(pairAgent(server.store('Iris'), formatPairingCode({ ...parsed, owner: 'a'.repeat(64) }), () => undefined, 10, () => Promise.resolve(''))).rejects.toThrow(/another owner than the code/);
    await expect(pair('Iris', formatPairingCode({ ...parsed, serverKey: 'a'.repeat(64) })).done).rejects.toThrow(/already set up/);
  });

  it('takes other owner keys only from a person who types their fingerprint', async () => {
    const hermes = await server.agent(owner, 'Iris', [project.id]);
    const before = hermes.store.requireIdentity();
    // Somebody with keys of his own, a code for them and the server. He signs that the real owner came before him
    const thief = generateKeyPair();
    const code = formatPairingCode({ ...parsePairingCode(invitation.code), owner: keyId(thief.publicKeys) });
    let line: unknown = signOwnerLine(thief, [before.owner]);
    server.tamper = (req, answer): unknown => (isStatus(req.path) ? { ...answer as object, owner: thief.publicKeys, line } : answer);
    const files = (): string => JSON.stringify([hermes.store.identity(), hermes.store.read('pairing.json')]);
    const known = files();
    server.requests = [];
    const attempt = (ask?: () => Promise<string>): Promise<unknown> => pairAgent(hermes.store, code, () => undefined, 10, ask);
    await expect(attempt()).rejects.toThrow(/person.*terminal/);
    await expect(attempt(() => Promise.resolve(fingerprint(before.owner)))).rejects.toThrow(/not the fingerprint/);
    line = undefined;
    await expect(attempt(() => Promise.resolve(fingerprint(thief.publicKeys)))).rejects.toThrow(/do not follow/);
    expect(files()).toBe(known);
    expect(server.requests.filter((request) => request.endsWith('/request'))).toEqual([]);
  });

  it('ends when refused or too late', async () => {
    await invitation.reject();
    await expect(invitation.check()).rejects.toThrow(/used or has expired/);
    invitation = new Invitation(owner, { name: 'Late' }, [project.id]);
    await invitation.start();
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 11 * 60_000);
    await expect(invitation.check()).rejects.toThrow(/used or has expired/);
  });
});

it('gives every agent its own directory next to the one of the owner', () => {
  vi.stubEnv('AGENTBOARD_CLIENT_HOME', '/keys');
  expect(defaultDirectory()).toBe('/keys');
  expect(defaultDirectory('codex')).toBe('/keys-codex');
  for (const name of ['', '../x', '-a', 'A', 'a b', 'a'.repeat(41)]) expect(() => defaultDirectory(name)).toThrow('small letters');
  vi.unstubAllEnvs();
});
