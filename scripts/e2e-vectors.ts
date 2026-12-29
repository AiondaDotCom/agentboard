// Adds missing vectors to tests/fixtures/e2e-vectors.json. Existing ones are kept,
// because they must stay readable forever. `npx tsx scripts/e2e-vectors.ts`
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { appendEntry, commit, EMPTY_CHAIN, entryHash, type ChainEntry, type Closing } from '../src/e2e/chain.js';
import { encode, toBase64 } from '../src/e2e/encoding.js';
import { envelopeHash, sealText, wrapProjectKey, wrappedKeyHash } from '../src/e2e/wrapped-key.js';
import { generateKeyPair, keyId, sign } from '../src/e2e/keys.js';
import { memberListHash, signMemberList } from '../src/e2e/membership.js';
import { signOwnerChange, signOwnerLine } from '../src/e2e/owner-change.js';
import { pairingCommitment, pairingNumber, pairingProof } from '../src/e2e/pairing.js';
import { createVault, newPhrase } from '../src/e2e/vault.js';

const [owner, agent] = [generateKeyPair(), generateKeyPair()];
const projectKey = randomBytes(32);
const field = { projectId: 'project-1', objectType: 'ticket', objectId: 'ticket-1', field: 'title' };
const text = 'Prüfung 🔐';
const envelope = sealText(text, field, 1, 1, projectKey, agent);
const wrapped = wrapProjectKey(projectKey, 'project-1', 1, agent.publicKeys);
const list = signMemberList({ projectId: 'project-1', epoch: 1, members: [{ agentId: 'a1', name: 'Hermes', keys: agent.publicKeys }], wrapped: [wrapped] }, null, owner);
const plain = commit('backlog', { projectId: 'project-1', objectId: 'ticket-1', field: 'column' });
const entry = appendEntry(EMPTY_CHAIN, {
  projectId: 'project-1', epoch: 1, time: 1798459200000, operationId: 'op-1',
  changes: [{ kind: 'ticket.create', objectId: 'ticket-1', sealed: { title: envelopeHash(envelope) }, plain: { column: plain.commitment } }],
}, agent);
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

// New keys of the owner: one entry, signed by them, with a list that names a computer
const [before, after, laptop] = [generateKeyPair(), generateKeyPair(), generateKeyPair()];
const again = [projectKey, randomBytes(32)].map((key, index) => wrapProjectKey(key, 'project-1', index + 1, after.publicKeys));
const newList = signMemberList({ projectId: 'project-1', epoch: 2, members: [{ agentId: 'c1', name: 'Laptop', keys: laptop.publicKeys, computer: true }], wrapped: again }, null, after);
const changeEntry = appendEntry({ seq: 1, hash: entryHash(entry) }, {
  projectId: 'project-1', epoch: 2, time: 1798459200000, operationId: 'op-2',
  changes: [{ kind: 'owner.change', objectId: 'project-1' }, { kind: 'members.update', objectId: 'project-1', sealed: { list: memberListHash(newList) } }],
}, after);
const ownerChange = {
  before: before.publicKeys, after: after.publicKeys, beforeId: keyId(before.publicKeys), afterId: keyId(after.publicKeys),
  line: signOwnerLine(after, [before.publicKeys]), approval: signOwnerChange(before, after.publicKeys, [before.publicKeys]),
  list: newList, listHash: memberListHash(newList), entry: changeEntry, entryHash: entryHash(changeEntry),
};

// The same without the key of epoch 1, which is gone
const lostEntry = appendEntry({ seq: 1, hash: entryHash(entry) }, {
  projectId: 'project-1', epoch: 2, time: 1798459200000, operationId: 'op-7',
  changes: [{ kind: 'owner.change', objectId: 'project-1', epochs: [1] }, { kind: 'members.update', objectId: 'project-1', sealed: { list: memberListHash(newList) } }],
}, after);

const file = 'tests/fixtures/e2e-vectors.json';
const existing = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown> : {};
// Signed by the owner of the file, who may be older than this run
const signer = (existing['owner'] ?? owner) as typeof owner;
const deleteSource = appendEntry({ seq: 7, hash: 'a'.repeat(64) }, {
  projectId: 'project-1', epoch: 1, time: 1798459200000, operationId: 'op-2', takeover: true,
  changes: [{ kind: 'takeover.delete-source', objectId: 'project-1', parentId: 'readable-project-1' }],
}, signer);
const device = (existing['agent'] ?? agent) as typeof agent;
const close = (closing: Closing, seq: number, operationId: string, isPurged = false): { entry: ChainEntry; hash: string } => {
  const closed = appendEntry({ seq, hash: 'b'.repeat(64) }, {
    projectId: 'project-1', epoch: isPurged ? 2 : 3, time: 1798459200000, operationId,
    changes: [{ kind: 'restore.close', objectId: 'project-1', closing }, ...(isPurged ? [] : [{ kind: 'members.update', objectId: 'project-1', sealed: { list: 'c'.repeat(64) } }])],
  }, signer);
  return { entry: closed, hash: entryHash(closed) };
};
const order = appendEntry({ seq: 8, hash: 'd'.repeat(64) }, {
  projectId: 'project-1', epoch: 2, time: 1798459200000, operationId: 'op-3', changes: [{ kind: 'ticket.purge', objectId: 'ticket-1', refers: { seq: 8, hash: 'd'.repeat(64) } }],
}, signer);
const closing: Closing = {
  number: 3, set: 'data-2', lost: [{ seq: 2, index: 0 }, { seq: 4, index: 1, file: 'e'.repeat(64) }],
  dropped: [{ number: 2, hash: 'f'.repeat(64), common: { seq: 5, hash: 'a'.repeat(64) } }], purges: [order],
};
const [unblock, restart] = [{ agentId: 'a1', agent: keyId(device.publicKeys), blockedAt: '2026-12-28 12:00:00' }, { agentId: 'a1', apiKey: 'agent-key', time: 1798459200000 }];
const directory = { v: 1, owner: keyId(signer.publicKeys), version: 4, projects: { 'project-1': 'encrypted' }, decided: { 'project-1': { as: 'uncheckable', of: null }, 'project-2': { as: 'givenUp', of: 'readable-1' }, 'readable-2': { as: 'target', of: 'project-3' } } };
const restored = {
  closing: close(closing, 9, 'op-4'), withEpochs: close({ ...closing, epochs: [1] }, 9, 'op-5'), purged: close({ number: 1, set: 'data-2', lost: [], dropped: [], purges: [] }, 9, 'op-6', true),
  unblock: { value: unblock, signature: sign('agent-unblock', unblock, signer.secretKeys) }, restart: { value: restart, signature: sign('access-restart', restart, device.secretKeys) },
  directory: { value: directory, signature: sign('project-directory', directory, signer.secretKeys) },
};
// A split that names itself, the ones before and the keys inside
const later = await createVault(4, factors, { current: ownerKeys[0], former: [ownerKeys[1]] }, ['0123456789abcdef0123456789abcdef']);
fs.writeFileSync(file, `${JSON.stringify({
  note: 'Test keys only. Never use them.',
  encoding: { purpose: 'test', value, hex: encode('test', value).toString('hex') },
  owner, agent, ownerId: keyId(owner.publicKeys), agentId: keyId(agent.publicKeys),
  projectKey: toBase64(projectKey), field, text, envelope, envelopeHash: envelopeHash(envelope),
  wrapped, wrappedHash: wrappedKeyHash(wrapped), list, listHash: memberListHash(list),
  plain: { ...plain, context: { projectId: 'project-1', objectId: 'ticket-1', field: 'column' } },
  entry, entryHash: entryHash(entry), deleteSource, deleteSourceHash: entryHash(deleteSource),
  pairing: { id: 'pair-1', secret, agentNonce, ownerNonce, commitment, proof: pairingProof(secret, 'pair-1', agent.publicKeys, commitment), number: pairingNumber('pair-1', agent.publicKeys, keyId(owner.publicKeys), agentNonce, ownerNonce) },
  vault: { ...vault, factors, secretKeys: ownerKeys.map((pair) => pair.secretKeys), keyIds: ownerKeys.map((pair) => keyId(pair.publicKeys)) },
  ownerChange, ownerChangeLost: { after: after.publicKeys, entry: lostEntry, hash: entryHash(lostEntry) }, restored,
  vaultAfterRestore: { ...later, factors, secretKeys: ownerKeys.map((pair) => pair.secretKeys), keyIds: ownerKeys.map((pair) => keyId(pair.publicKeys)) },
  ...existing,
}, null, 2)}\n`);
