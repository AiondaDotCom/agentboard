import { randomBytes } from 'node:crypto';
import os from 'node:os';
import { generateKeyPair, isSigned, keyId, parsePublicKeys, sign, type KeyPair, type PublicKeys, type SecretKeys, type Signature } from '../../src/e2e/keys.js';
import {
  formatPairingCode, isPairingProof, newPairingNonce, newPairingSecret, pairingCommitment, pairingNumber, pairingProof, parsePairingCode,
} from '../../src/e2e/pairing.js';
import { formerOwners } from '../../src/e2e/owner-change.js';
import { startAccess } from './access.js';
import { Api, ServerError } from './api.js';
import { message, MessageError, type Message } from './message.js';
import { listOf } from './owner-projects.js';
import type { Approval } from './prepared-agents.js';
import { Project, type Workspace } from './project.js';
import { Restore, waitingProjects } from './restore.js';
import { confirmOwner } from './replace-owner.js';
import type { Identity, Store } from './store.js';

const LIFETIME = 10 * 60_000;
const AGENT_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const PENDING_FILE = 'pairing.json';

interface Status {
  readonly request: { keys: unknown; commitment: string; proof: string; host: string } | null;
  readonly ownerNonce: string | null;
  readonly agentNonce: string | null;
  readonly approval: { approval: Approval; signature: Signature } | null;
}

const wait = (milliseconds: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, milliseconds));

// ---- Owner ----

/** What the owner decides about: compare the number, then allow or refuse. */
export interface PairingRequest { readonly number: string; readonly host: string; readonly fingerprint: string }

/** One invitation. Lives in memory: if the client of the owner stops, the code is void. */
export class Invitation {
  readonly code: string;
  readonly pairingId = randomBytes(24).toString('base64url');
  private readonly secret = newPairingSecret();
  private readonly nonce = newPairingNonce();
  private readonly expiresAt = Date.now() + LIFETIME;
  private keys: PublicKeys | undefined;
  /** The first request, exactly. If its commitment could change later, a matching number could be searched for. */
  private first: string | undefined;
  private shown = false;
  /** The agent existed before, so it can have an old key somewhere. */
  private hadKey = false;
  /** Where the old key stays for now. For the owner. */
  notes: Message[] = [];
  private closed = false;

  /** Without an id the server creates a new agent with this name. Without projects the agent is only prepared, for example for a takeover. */
  constructor(private readonly workspace: Workspace, private agent: { id?: string; name: string }, readonly projectIds: readonly string[]) {
    const { server, serverKey, owner } = workspace.identity;
    this.code = formatPairingCode({ server, serverKey, owner: keyId(owner), pairingId: this.pairingId, secret: this.secret });
  }

  async start(): Promise<void> {
    const { id, name } = this.agent;
    // The approval could not write there, and the code would be used up by then. Projects that wait after a restore take the agent when they are closed
    const waiting = await waitingProjects(this.workspace);
    const projects = await this.projects(waiting, id !== undefined);
    const isMember = ({ state }: Project): boolean => id !== undefined && state.list?.members.some((member) => member.agentId === id) === true;
    const outdated = projects.filter((project) => project.warning !== null && !waiting.has(project.id) && (this.projectIds.includes(project.id) || isMember(project)));
    if (outdated.length > 0) throw new MessageError(message('These projects still belong to the earlier owner keys: {projects}. First change them to the new keys, under "Owner keys and computers". Then create the code.', { projects: listOf(outdated) }));
    const later = projects.filter((project) => waiting.has(project.id) && !project.state.purged && isMember(project));
    this.notes = [];
    if (later.length > 0) this.notes.push(message('These projects wait until you finish the restore of the server: {projects}. Until then, the old key of this agent stays a member there. Finishing the restore replaces it.', { projects: listOf(later) }));
    const { unseen } = await this.workspace.ids();
    if (id !== undefined && unseen.length > 0) this.notes.push(message('Your signed list names encrypted projects that the server does not show and this computer does not know: {projects}. They may be lost, or the server hides them. If this agent is a member there, its old key stays valid in them. Check this on the computer that created them.', { projects: unseen }));
    const { agentId } = await this.call('', { pairingId: this.pairingId, ...(id === undefined ? { name } : { agentId: id }) }) as { agentId: string };
    // The id only counts together with the keys in the signed list, but it must not take over a member
    const members = [...projects.flatMap((project) => project.state.list?.members ?? []), ...this.workspace.prepared.list()];
    if (id !== undefined && agentId !== id) throw new Error('The server answered with another agent');
    // The person chose by name, and the server says which id belongs to it
    const signed = id === undefined ? undefined : members.find((member) => member.agentId === id);
    if (signed !== undefined && signed.name !== name) throw new Error(`The server calls this agent "${name}", but you have approved it as "${signed.name}"`);
    if (id === undefined && members.some((member) => member.agentId === agentId)) throw new Error('The server gave the new agent the id of another one');
    if (!AGENT_ID.test(agentId)) throw new Error('The server gave the new agent an invalid id');
    this.hadKey = id !== undefined;
    this.agent = { id: agentId, name };
  }

  /** The first request counts. A wrong one ends the invitation instead of waiting for a better one. */
  async check(): Promise<PairingRequest | null> {
    this.requireOpen();
    const status = await this.workspace.api.call<Status>('GET', `/pairings/${this.pairingId}`);
    const { request } = status;
    if (request === null) return null;
    const keys = parsePublicKeys(request.keys);
    const exact = JSON.stringify([keyId(keys), request.commitment, request.proof]);
    if (this.first !== undefined && this.first !== exact) return this.fail('The request was exchanged');
    if (!isPairingProof(request.proof, this.secret, this.pairingId, keys, request.commitment)) return this.fail('Someone without the code tried to use this invitation');
    this.keys = keys;
    this.first = exact;
    if (status.ownerNonce === null) await this.call(`/${this.pairingId}/answer`, { nonce: this.nonce });
    if (status.agentNonce === null) return null;
    if (pairingCommitment(this.pairingId, keys, status.agentNonce) !== request.commitment) return this.fail('The agent did not keep to its first message');
    const number = pairingNumber(this.pairingId, keys, keyId(this.workspace.identity.owner), status.agentNonce, this.nonce);
    this.shown = true;
    return { number, host: request.host, fingerprint: keyId(keys) };
  }

  /** Projects first: when the agent gets its key, everything is ready to read. */
  async approve(): Promise<void> {
    if (!this.shown) throw new Error('The agent is not ready yet');
    const request = await this.check();
    if (request === null || this.keys === undefined) throw new Error('The agent is not ready yet');
    const { keys } = this;
    const agent = { id: this.agent.id as string, name: this.agent.name };
    // Where it is a member already, it could not read anything any more with its new keys
    const waiting = await waitingProjects(this.workspace);
    // If one cannot be read, this can be tried again
    const projects = await this.projects(waiting, this.hadKey);
    this.closed = true;
    const joined = projects.filter(({ state }) => state.list?.members.some((member) => member.agentId === agent.id) === true);
    const chosen = [...new Set([...this.projectIds, ...joined.map((project) => project.id)])];
    // After a restore, the agent first brings back what is missing there. The closing entry makes it a member
    const failed: string[] = [];
    for (const id of chosen.filter((each) => !waiting.has(each))) {
      try {
        const project = await this.workspace.open(id);
        await project.changeMembers((members) => [...members.filter((member) => member.agentId !== agent.id), { agentId: agent.id, name: agent.name, keys }]);
      } catch (error) {
        failed.push(`${id} (${(error as Error).message})`);
      }
    }
    if (failed.length > 0) {
      await this.reject().catch(() => undefined);
      throw new MessageError(message('The agent was not allowed, because these projects could not be changed: {projects}. If it was a member there, its old key still works in them. Create a new code when the server works again, or remove the agent.', { projects: failed }));
    }
    const approval: Approval = { pairingId: this.pairingId, agent: keyId(keys), agentId: agent.id, name: agent.name };
    const signature = sign('pairing-approval', { ...approval }, this.workspace.identity.keys.secretKeys);
    // Before the server knows: if its answer is lost, the agent is still known here
    this.workspace.prepared.add(keys, approval, signature);
    await this.call(`/${this.pairingId}/approve`, { approval, signature });
    if (waiting.size > 0) await new Restore(this.workspace).grant(agent.id, chosen.filter((id) => waiting.has(id)));
  }

  /** For projects that wait for the owner, the copies here have to do: the server has older ones or none. */
  private async projects(waiting: ReadonlySet<string>, hadKey: boolean): Promise<Project[]> {
    const { api, directory, identity, problems, store } = this.workspace;
    const unreadable: string[] = [];
    let projects: Project[];
    if (waiting.size === 0) {
      projects = await this.workspace.refresh();
      unreadable.push(...[...problems.keys()].filter((id) => id !== 'project-directory'));
    } else {
      const opened = (await this.workspace.ids()).all.map(async (id) => (waiting.has(id) ? new Project(id, identity, api, store)
        : this.workspace.open(id).catch(() => { unreadable.push(id); return null; })));
      projects = (await Promise.all(opened)).filter((project) => project !== null && (waiting.has(project.id) || !project.state.purged)) as Project[];
    }
    // Nobody can be a member of a project the owner has given up
    const missing = unreadable.filter((id) => this.projectIds.includes(id) || (hadKey && !directory.isGivenUp(id)));
    if (missing.length === 0) return projects;
    throw new MessageError(message(hadKey ? 'These encrypted projects cannot be read at the moment: {projects}. The agent could keep its old key there. Nothing was changed. Try again later.'
      : 'These encrypted projects cannot be read at the moment: {projects}. The agent cannot become a member there. Nothing was changed. Try again later.', { projects: missing.join(', ') }));
  }

  async reject(): Promise<void> {
    this.closed = true;
    await this.call(`/${this.pairingId}/reject`, {});
  }

  private async fail(message: string): Promise<never> {
    await this.reject();
    throw new Error(`${message}. Nothing was allowed. Create a new code`);
  }

  private requireOpen(): void {
    if (this.closed || Date.now() > this.expiresAt) throw new Error('This code was used or has expired. Create a new one');
  }

  private call(route: string, body: unknown): Promise<unknown> {
    return this.workspace.api.call('POST', `/pairings${route}`, body);
  }
}

// ---- Agent ----

interface Pending { readonly code: string; readonly keys: KeyPair; readonly nonce: string; ownerNonce?: string }

/** An earlier attempt may have arrived although its answer did not. Then only a newer time counts. */
async function claim(api: Api, pairingId: string, secretKeys: SecretKeys): Promise<{ apiKey: string; access: string }> {
  for (let attempt = 1; ; attempt++) {
    const time = Date.now();
    try {
      return await api.call('POST', `/pairings/${pairingId}/claim`, { time, signature: sign('pairing-claim', { pairingId, time }, secretKeys) });
    } catch (error) {
      if (!(error instanceof ServerError) || error.code !== 'claim_outdated' || attempt === 3) throw error;
      await wait(10);
    }
  }
}

/**
 * Runs `pair <code>`. The same command continues after an interruption.
 * A code can come from a ticket, so an agent that is set up already only gets
 * another owner if a person types the fingerprint of the new keys: without
 * `askFingerprint`, there is no person.
 */
export async function pairAgent(store: Store, code: string, show: (text: string) => void, pollEvery = 1000, askFingerprint?: () => Promise<string>): Promise<Identity> {
  const { server, serverKey, owner, pairingId, secret } = parsePairingCode(code.trim());
  if (store.read('owner.json') !== undefined) throw new Error('This computer is set up for the owner. An agent needs its own keys: add --as <name> to the command, for example --as codex');
  const existing = store.identity();
  const refuse = (): never => { throw new Error(`This computer is already set up for ${existing?.server ?? ''}. A code cannot change that. For a second setup, add --as <name> to the command`); };
  if (existing !== undefined && (existing.role === 'owner' || existing.server !== server || existing.serverKey !== serverKey)) refuse();
  const api = new Api(server, serverKey, {}, pairingId);
  const route = `/pairings/${pairingId}`;
  if (existing !== undefined && keyId(existing.owner) !== owner) {
    if (askFingerprint === undefined) throw new Error('This code is for other owner keys than the ones this agent knows. Nothing was changed. If the owner has new keys, a person gets their fingerprint from the owner, outside of Agentboard, and runs the same command in a terminal. An AI must not do this');
    // After a restore, "replace-owner" has no access to ask with. The code names the new keys, and the server shows them
    const named = await api.call<{ owner: unknown; line: unknown }>('GET', route);
    const next = parsePublicKeys(named.owner);
    if (keyId(next) !== owner) throw new Error('The server names another owner than the code. Nothing was changed');
    const former = await confirmOwner(existing.owner, next, named.line, askFingerprint);
    // Confirmed for good, as with "replace-owner". If this is interrupted, nobody has to be asked again
    store.saveIdentity({ ...store.requireIdentity(), owner: next, former });
  }
  const stored = store.read(PENDING_FILE) as Pending | undefined;
  const pending: Pending = stored?.code === code.trim() ? stored : { code: code.trim(), keys: generateKeyPair(), nonce: newPairingNonce() };
  store.write(PENDING_FILE, pending);
  const { publicKeys, secretKeys } = pending.keys;
  const commitment = pairingCommitment(pairingId, publicKeys, pending.nonce);
  await api.call('POST', `${route}/request`, {
    keys: publicKeys, commitment, proof: pairingProof(secret, pairingId, publicKeys, commitment), host: os.hostname().slice(0, 100),
  });

  let shown = false;
  const deadline = Date.now() + LIFETIME;
  while (Date.now() < deadline) {
    const status = await api.call<Status & { owner: unknown; line: unknown }>('GET', route);
    const ownerKeys = parsePublicKeys(status.owner);
    if (keyId(ownerKeys) !== owner) throw new Error('The server names another owner than the code. Nothing was set up');
    if (status.ownerNonce !== null) {
      if (pending.ownerNonce !== undefined && pending.ownerNonce !== status.ownerNonce) throw new Error('The answer of the owner was exchanged. Ask for a new code');
      pending.ownerNonce = status.ownerNonce;
      store.write(PENDING_FILE, pending);
      if (status.agentNonce === null) await api.call('POST', `${route}/reveal`, { nonce: pending.nonce });
      if (!shown) {
        const number = pairingNumber(pairingId, publicKeys, owner, pending.nonce, status.ownerNonce);
        show(`Waiting for approval, number ${number.slice(0, 3)} ${number.slice(3)}`);
        shown = true;
      }
    }
    if (status.approval !== null) {
      const { approval, signature } = status.approval;
      const { agent, agentId, name } = approval;
      const isOurs = approval.pairingId === pairingId && agent === keyId(publicKeys);
      if (!isOurs || !isSigned('pairing-approval', { pairingId, agent, agentId, name }, signature, ownerKeys)) throw new Error('The approval is not signed by the owner. Nothing was set up');
      const { apiKey, access } = await claim(api, pairingId, secretKeys);
      const identity: Identity = { role: 'agent', server, serverKey, owner: ownerKeys, former: formerOwners(ownerKeys, status.line), keys: pending.keys, agentId, name, credential: apiKey,
        // Only to read the own copy, also what a restore has put aside. Nothing new is wrapped for them
        ...(existing?.agentId === agentId ? { formerKeys: [existing.keys, ...existing.formerKeys ?? []] } : {}) };
      await store.exclusively('access.json', () => { startAccess(store, access); return Promise.resolve(); });
      store.saveIdentity(identity);
      store.remove(PENDING_FILE);
      return identity;
    }
    await wait(pollEvery);
  }
  throw new Error('Nobody approved in time. Ask for a new code');
}
