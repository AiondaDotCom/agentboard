// Adds missing vectors to tests/fixtures/e2e-vectors.json. Existing ones are kept,
// because they must stay readable forever. `npx tsx scripts/e2e-vectors.ts`
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { applyAccess, emptyAccess, type AccessState } from '../src/e2e/access.js';
import { blockHash } from '../src/e2e/block.js';
import { encode, toBase64 } from '../src/e2e/encoding.js';
import { signCard, signEntry, type Access, type Admin, type ChainHead, type Entry, type Member } from '../src/e2e/entry.js';
import { buildBoard, openEntry, stateChanges, type Step } from '../src/e2e/history.js';
import { generateKeyPair, keyId, sign, type KeyPair } from '../src/e2e/keys.js';
import { signOwnerChange, signOwnerLine } from '../src/e2e/owner-change.js';
import { pairingCommitment, pairingNumber, pairingProof } from '../src/e2e/pairing.js';
import { pack, type PackedChange } from '../src/e2e/payload.js';
import { createVault, newPhrase } from '../src/e2e/vault.js';
import { wrapProjectKey, wrappedKeyHash, type WrappedKey } from '../src/e2e/wrapped-key.js';

const file = 'tests/fixtures/e2e-vectors.json';
const existing = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown> : {};
// The same participants in all vectors, also in ones from an earlier run
const [owner, agent] = [(existing['owner'] ?? generateKeyPair()) as KeyPair, (existing['agent'] ?? generateKeyPair()) as KeyPair];
const TIME = 1798459200000;
const projectKey = randomBytes(32);
const wrapped = wrapProjectKey(projectKey, 'project-1', 1, agent.publicKeys);
const [secret, agentNonce, ownerNonce] = [randomBytes(32), randomBytes(32), randomBytes(32)].map(toBase64) as [string, string, string];
const commitment = pairingCommitment('pair-1', agent.publicKeys, agentNonce);
const value = { z: [null, true, false, 0, 9007199254740991], a: { ü: 'é', B: [] } };

// With characters that NFKC changes
const factors = {
  password: 'Fünf blaue Köche ﬁnden ½ Mond', phrase: newPhrase(),
  passkeys: ['Laptop', 'Schlüssel 🔑'].map((name) => ({ name, credentialId: toBase64(randomBytes(20)), prfInput: toBase64(randomBytes(32)), prf: toBase64(randomBytes(32)) })),
};
const ownerKeys = [generateKeyPair(), generateKeyPair()] as const;
const vault = await createVault(3, factors, { current: ownerKeys[0], former: [ownerKeys[1]] });
// A split that names itself, the ones before and the keys inside
const later = await createVault(4, factors, { current: ownerKeys[0], former: [ownerKeys[1]] }, ['0123456789abcdef0123456789abcdef']);

const [before, after] = [generateKeyPair(), generateKeyPair()];
const ownerChange = {
  before: before.publicKeys, after: after.publicKeys, beforeId: keyId(before.publicKeys), afterId: keyId(after.publicKeys),
  line: signOwnerLine(after, [before.publicKeys]), approval: signOwnerChange(before, after.publicKeys, [before.publicKeys]),
};

const [unblock, restart] = [{ agentId: 'a1', agent: keyId(agent.publicKeys), blockedAt: '2026-12-28 12:00:00' }, { agentId: 'a1', apiKey: 'agent-key', time: TIME }];
const directory = { v: 1, owner: keyId(owner.publicKeys), version: 4, projects: { 'project-1': 'encrypted', 'readable-3': 'deleted' }, decided: { 'project-1': { as: 'uncheckable', of: null }, 'project-2': { as: 'givenUp', of: 'readable-1' }, 'readable-2': { as: 'target', of: 'project-3' } } };
const statements = {
  unblock: { value: unblock, signature: sign('agent-unblock', unblock, owner.secretKeys) }, restart: { value: restart, signature: sign('access-restart', restart, agent.secretKeys) },
  directory: { value: directory, signature: sign('project-directory', directory, owner.secretKeys) },
};

/** A whole project with every kind of decision, as a server stores it. */
function project(): Record<string, unknown> {
  const id = 'project-0002';
  const [next, laptop] = [generateKeyPair(), generateKeyPair()];
  const keys = [1, 2, 3, 4].map(() => randomBytes(32));
  const hermes: Member = { agentId: 'agent-hermes', name: 'Hermes 🔐', keys: agent.publicKeys };
  const computer: Member = { agentId: 'computer-1', name: 'Laptop', keys: laptop.publicKeys, computer: true };
  const line = [next.publicKeys, owner.publicKeys] as const;
  let access: AccessState = emptyAccess(id, line[0]);
  const written: { entry: Entry; blocks: (Buffer | null)[]; changes: readonly PackedChange[] }[] = [];
  const [steps, wrappedKeys]: [Step[], WrappedKey[]] = [[], []];
  const placeOf = (wanted: string): { seq: number; index: number } | undefined => written.map(({ entry }) => ({ seq: entry.seq, index: entry.blocks.findIndex((block) => block.id === wanted) })).find(({ index }) => index >= 0);
  const members = (list: readonly Member[], epochs: readonly number[], by: KeyPair, removed: readonly string[] = []): Access => {
    const given = epochs.flatMap((epoch) => [by.publicKeys, ...list.map((member) => member.keys)].map((recipient) => wrapProjectKey(keys[epoch - 1] as Buffer, id, epoch, recipient)));
    wrappedKeys.push(...given);
    return { members: list, removed, keys: Object.fromEntries(given.map((each) => [`${String(each.epoch)}/${each.recipient}`, wrappedKeyHash(each)])) };
  };
  const add = (author: KeyPair, changes: readonly PackedChange[], admin?: Admin, epoch = access.epoch): ChainHead => {
    const blocks = changes.length === 0 ? [] : pack(changes, { projectId: id, epoch }, keys[epoch - 1] as Buffer);
    const entry = signEntry(access.head, { projectId: id, epoch, time: TIME + written.length, operationId: `operation-${String(written.length + 1)}`, blocks: blocks.map(({ id: block, data }) => ({ id: block, hash: blockHash(data) })), ...(admin === undefined ? {} : { admin }) }, author);
    access = applyAccess(access, entry, line, placeOf);
    written.push({ entry, blocks: blocks.map(({ data }) => data), changes });
    steps.push({ ...openEntry({ entry, blocks: blocks.map(({ data }) => data) }, keys[epoch - 1]), access });
    return access.head;
  };
  const change = (kind: string, objectId: string, content?: Record<string, unknown>, more: Record<string, unknown> = {}, bytes?: Buffer): PackedChange => ({ head: { kind, objectId, ...more }, ...(content === undefined ? {} : { content }), ...(bytes === undefined ? {} : { file: bytes }) });
  const board = (): ReturnType<typeof buildBoard> => buildBoard(id, line[0], steps);

  add(owner, [change('project.create', id, { name: 'Prüfung 🔐', columns: ['todo', 'done'], 'column:todo': 'Offen', 'column:done': 'Fertig' })], { card: signCard(id, owner), access: members([hermes, computer], [1], owner) });
  add(agent, [change('ticket.create', 'ticket-0001', { title: 'Bleibt \ufeff', group: 'Gruppe', priority: 'high' }), change('ticket.create', 'ticket-0002', { title: 'Geht' }), change('comment.create', 'comment-0001', { body: 'Größe' }, { parentId: 'ticket-0001' })]);
  // Larger than a block, so that its parts have to be put together
  add(laptop, [change('draft.save', 'draft-0001', { title: 'Entwurf' }, { parentId: 'ticket-0001' }, Buffer.from(`<p>${'ü'.repeat(5000)}</p>`))]);
  const refers = add(agent, [change('ticket.delete', 'ticket-0002')]);
  // Correctly signed, but not allowed. It stays and changes nothing
  add(agent, [change('ticket.update', 'ticket-0001', { column: 'unknown' })]);
  const second = steps[1] as Step;
  const remove = second.content !== 'gone' && 'changes' in second.content ? second.content.changes[1]?.blocks ?? [] : [];
  add(owner, [change('ticket.purge', 'ticket-0002', undefined, { refers })], { remove: { blocks: remove, rejected: [5] } });
  add(owner, [], { access: members([hermes], [2], owner, ['computer-1']) }, 2);
  add(next, [], { owner: true, card: signCard(id, next), access: members([hermes], [1, 2, 3], next) }, 3);
  add(next, stateChanges(board()), { close: { number: 2, set: 'data-2', dropped: [{ number: 1, hash: 'a'.repeat(64), common: refers }], lost: [] }, access: members([hermes], [4], next) }, 4);
  const { columns, texts, tickets, refused } = board();
  return {
    id, line, keys: keys.map(toBase64), wrappedKeys, board: { columns, texts, tickets: [...tickets.values()], refused: [...refused.keys()] },
    entries: written.map(({ entry, blocks, changes }) => ({
      entry, blocks: blocks.map((data, index) => (data === null || remove.includes(entry.blocks[index]?.id ?? '') ? null : toBase64(data))),
      changes: changes.map(({ head, content, file: bytes }) => ({ head, ...(content === undefined ? {} : { content }), ...(bytes === undefined ? {} : { file: toBase64(bytes) }) })),
    })),
    head: access.head,
  };
}

const vectors = {
  note: 'Test keys only. Never use them.',
  encoding: { purpose: 'test', value, hex: encode('test', value).toString('hex') },
  owner, agent, ownerId: keyId(owner.publicKeys), agentId: keyId(agent.publicKeys),
  projectKey: toBase64(projectKey), wrapped, wrappedHash: wrappedKeyHash(wrapped),
  pairing: { id: 'pair-1', secret, agentNonce, ownerNonce, commitment, proof: pairingProof(secret, 'pair-1', agent.publicKeys, commitment), number: pairingNumber('pair-1', agent.publicKeys, keyId(owner.publicKeys), agentNonce, ownerNonce) },
  vault: { ...vault, factors, secretKeys: ownerKeys.map((pair) => pair.secretKeys), keyIds: ownerKeys.map((pair) => keyId(pair.publicKeys)) },
  vaultAfterRestore: { ...later, factors, secretKeys: ownerKeys.map((pair) => pair.secretKeys), keyIds: ownerKeys.map((pair) => keyId(pair.publicKeys)) },
  ownerChange, statements,
};
fs.writeFileSync(file, `${JSON.stringify({ ...vectors, ...existing, project: existing['project'] ?? project() }, null, 1)}\n`);
