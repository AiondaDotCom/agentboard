import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentboardDB } from '../../../src/db/database.js';
import { generateKeyPair, sign, type KeyPair } from '../../../src/e2e/keys.js';
import { newPairingNonce } from '../../../src/e2e/pairing.js';
import { DeviceSignInService } from '../../../src/services/device-sign-in.js';
import type { Agent } from '../../../src/types.js';

const keys = generateKeyPair();
const other = generateKeyPair();
let db: AgentboardDB;
let service: DeviceSignInService;
let agent: Agent;
let blocked: string[];
let now: number;
let access: string;

beforeEach(() => {
  db = new AgentboardDB(':memory:');
  now = 1_800_000_000_000;
  blocked = [];
  service = new DeviceSignInService(db, (id, detail) => { blocked.push(`${id} ${detail}`); }, () => now);
  agent = db.createAgent('Hermes');
  service.approve(agent.id, keys.publicKeys);
  access = service.start(agent.id, keys.publicKeys);
});
afterEach(() => { db.close(); });

interface Attempt { session: { id: string; transcript: string }; input: Record<string, unknown> }
function attempt(current: string, version: number, changes: Record<string, unknown> = {}, by: KeyPair = keys): Attempt {
  const session = { id: randomUUID(), transcript: 'a'.repeat(64) };
  const values = { agentId: agent.id, apiKey: agent.apiKey, current, next: newPairingNonce(), version, unanswered: [] as string[], ...changes };
  return { session, input: { ...values, signature: sign('sign-in', { ...values, session: session.id, transcript: session.transcript }, by.secretKeys) } };
}
const signIn = ({ session, input }: Attempt): { version: number; token: string } => service.signIn(session, input);

describe('signing in with a key pair', () => {
  it('gives each connection its own access and changes the value every time', () => {
    const first = attempt(access, 1);
    const one = signIn(first);
    expect(one.version).toBe(2);
    expect(service.agentOf(one.token)?.id).toBe(agent.id);
    const two = signIn(attempt(first.input['next'] as string, 2));
    expect(two.version).toBe(3);
    // Several programs on one computer work at the same time
    expect([one, two].map(({ token }) => service.agentOf(token)?.name)).toEqual(['Hermes', 'Hermes']);
    expect(service.agentOf(agent.apiKey)).toBeUndefined();
    now += 60 * 60 * 1000;
    expect(service.agentOf(two.token)).toBeUndefined();
    expect(blocked).toEqual([]);
  });

  it('accepts the same values again if the answer was lost', () => {
    const first = attempt(access, 1);
    const lost = signIn(first);
    const again = attempt(access, 1, { next: first.input['next'], unanswered: [first.session.id] });
    const repeated = signIn(again);
    expect(repeated.version).toBe(2);
    expect(service.agentOf(lost.token)).toBeUndefined();
    // Even if the lost connection is not named
    const third = signIn(attempt(access, 1, { next: first.input['next'] }));
    expect(service.agentOf(repeated.token)).toBeUndefined();
    expect(service.agentOf(third.token)?.id).toBe(agent.id);
    expect(blocked).toEqual([]);
  });

  it('blocks both copies as soon as they differ', () => {
    const first = attempt(access, 1);
    const real = signIn(first);
    expect(service.agentOf(real.token)?.id).toBe(agent.id);
    // The connection has been used, so this is no lost answer
    expect(() => signIn(attempt(access, 1, { next: first.input['next'] }))).toThrow(/two copies.*version 1, the server 2/s);
    expect(service.agentOf(real.token)).toBeUndefined();
    expect(blocked).toEqual([`${agent.id} The computer has version 1, the server 2`]);
    expect(() => signIn(attempt(first.input['next'] as string, 2))).toThrow(/blocked since/);
    expect(blocked).toHaveLength(1);
    // Only a new approval lets it in again
    service.approve(agent.id, keys.publicKeys);
    expect(() => signIn(attempt(access, 1))).toThrow();
  });

  it.each([['another value', { current: newPairingNonce() }], ['another version', { version: 5 }]])('blocks with %s', (_name, changes) => {
    expect(() => signIn(attempt(access, 1, changes))).toThrow(/two copies/);
  });

  it('is not blocked by somebody without the key pair', () => {
    const good = attempt(access, 1);
    const elsewhere = { ...good, session: { ...good.session, transcript: 'b'.repeat(64) } };
    const wrong: Attempt[] = [
      attempt(newPairingNonce(), 1, {}, other), elsewhere, { ...good, input: { ...good.input, version: 2 } }, { ...good, input: { ...good.input, signature: undefined } },
      attempt(access, 1, { apiKey: 'ab-wrong' }), attempt(access, 1, { agentId: 'nobody' }),
    ];
    for (const each of wrong) expect(() => signIn(each)).toThrow(/not signed|not set up/);
    for (const changes of [{ agentId: 5 }, { apiKey: null }, { current: 'x' }, { next: 7 }, { version: 1.5 }, { unanswered: 'x' }, { unanswered: [1] }, { unanswered: Array<string>(501).fill('x') }, { unanswered: ['x'.repeat(37)] }]) {
      expect(() => signIn({ ...good, input: { ...good.input, ...changes } })).toThrow('Malformed sign-in');
    }
    expect(() => service.signIn(good.session, undefined)).toThrow('Malformed sign-in');
    expect(blocked).toEqual([]);
    expect(signIn(good).version).toBe(2);
  });

  it('refuses a sign-in that arrives after it was given up, without blocking', () => {
    const late = attempt(access, 1);
    const next = signIn(attempt(access, 1, { next: late.input['next'], unanswered: [late.session.id] }));
    service.agentOf(next.token);
    expect(() => signIn(late)).toThrow(/given up/);
    expect(blocked).toEqual([]);
    expect(service.agentOf(next.token)?.id).toBe(agent.id);
    // Forgotten after an hour, when the connection itself has long ended
    now += 60 * 60 * 1000;
    expect(signIn(attempt(late.input['next'] as string, 2)).version).toBe(3);
  });

  it('cannot end the connections of another agent', () => {
    const second = db.createAgent('Iris');
    service.approve(second.id, other.publicKeys);
    const theirs = attempt(service.start(second.id, other.publicKeys), 1, { agentId: second.id, apiKey: second.apiKey }, other);
    const { token } = signIn(theirs);
    signIn(attempt(access, 1, { unanswered: [theirs.session.id] }));
    expect(service.agentOf(token)?.id).toBe(second.id);
  });

  it('ends the access when the agent is removed, also by the command on the server', () => {
    const { token } = signIn(attempt(access, 1));
    db.devices.approve(agent.id, JSON.stringify(other.publicKeys));
    expect(service.agentOf(token)).toBeUndefined();
    db.devices.approve(agent.id, JSON.stringify(keys.publicKeys));
    expect(service.agentOf(token)?.id).toBe(agent.id);
    db.devices.block(agent.id);
    expect(service.agentOf(token)).toBeUndefined();
    db.devices.remove(agent.id);
    expect(service.agentOf(token)).toBeUndefined();
    db.deactivateAgent(agent.id);
    expect(service.agentOf(token)).toBeUndefined();
    service.remove(agent.id);
    expect(service.needsSignIn(agent.id)).toBe(false);
  });

  it('hands out the first value again until the agent has signed in, then only a copy would ask', () => {
    const again = service.start(agent.id, keys.publicKeys);
    expect(again).not.toBe(access);
    const { token } = signIn(attempt(again, 1));
    expect(() => service.start(agent.id, keys.publicKeys)).toThrow(/two copies/);
    expect(service.agentOf(token)).toBeUndefined();
    expect(blocked).toEqual([`${agent.id} The pairing code was used again`]);
    expect(() => service.start(agent.id, keys.publicKeys)).toThrow(/no longer counts/);
  });

  it('hands out nothing to another key pair or a removed agent', () => {
    expect(() => service.start(agent.id, other.publicKeys)).toThrow(/no longer counts/);
    service.remove(agent.id);
    expect(() => service.start(agent.id, keys.publicKeys)).toThrow(/no longer counts/);
  });
});
