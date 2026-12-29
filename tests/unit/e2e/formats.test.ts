import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { appendEntry, commit, EMPTY_CHAIN, entryHash, isEntrySigned, openingHash, parseEntry, verifyEntry, type ChainEntry, type ChainHead } from '../../../src/e2e/chain.js';
import { newKey } from '../../../src/e2e/cipher.js';
import { parseDirectory } from '../../../src/e2e/directory.js';
import { toBase64, type Encodable } from '../../../src/e2e/encoding.js';
import {
  envelopeHash, isEnvelopeSigned, openText, openUnchecked, openUncheckedBytes, parseEnvelope, sealText, unwrapProjectKey, wrapProjectKey, wrappedKeyHash, type Envelope, type FieldContext,
} from '../../../src/e2e/wrapped-key.js';
import { generateKeyPair, isSigned, keyId, keyPairFromSecret, sign, type KeyPair, type PublicKeys, type Signature } from '../../../src/e2e/keys.js';
import { formerOwners, isOwnerChangeSigned } from '../../../src/e2e/owner-change.js';
import { isListedKey, memberListHash, signMemberList, verifyMemberList, type Member, type MemberList } from '../../../src/e2e/membership.js';
import {
  formatPairingCode, isPairingProof, newPairingNonce, newPairingSecret, pairingCommitment, pairingNumber, pairingProof, parsePairingCode,
} from '../../../src/e2e/pairing.js';

const [owner, hermes, thief] = [generateKeyPair(), generateKeyPair(), generateKeyPair()];
const projectKey = newKey();
const field: FieldContext = { projectId: 'p1', objectType: 'ticket', objectId: 't1', field: 'title' };
const flip = (base64: string): string => { const bytes = Buffer.from(base64, 'base64'); bytes[0] = (bytes[0] ?? 0) ^ 1; return toBase64(bytes); };

describe('envelopes', () => {
  it('opens for a rescue whoever signed it, but only with the right key and place', () => {
    const [key, place] = [newKey(), { projectId: 'p', objectType: 'ticket', objectId: 't', field: 'title' }];
    const envelope = sealText('Grüße', place, 1, 1, key, thief);
    expect(() => openText(envelope, place, key, owner.publicKeys)).toThrow('Signature');
    expect(openUnchecked(envelope, place, key)).toBe('Grüße');
    expect(openUncheckedBytes(envelope, place, key)).toEqual(Buffer.from('Grüße'));
    expect(() => openUnchecked(envelope, place, newKey())).toThrow();
    expect(() => openUnchecked(envelope, { ...place, objectId: 'other' }, key)).toThrow();
  });

  const envelope = sealText('Geheim 🔐 \ufeff', field, 1, 3, projectKey, hermes);
  const open = (changed: Partial<Record<keyof Envelope, unknown>>, where = field, key = projectKey, author = hermes.publicKeys): string =>
    openText({ ...envelope, ...changed } as Envelope, where, key, author);

  it('return the exact text to members', () => {
    expect(open({})).toBe('Geheim 🔐 \ufeff');
    expect(open({}, field, projectKey)).toBe(openText(JSON.parse(JSON.stringify(envelope)) as Envelope, field, projectKey, hermes.publicKeys));
    expect(openText(sealText('', field, 1, 1, projectKey, hermes), field, projectKey, hermes.publicKeys)).toBe('');
    expect(JSON.stringify(envelope)).not.toContain('Geheim');
  });

  it('refuse any change, other place, key or author', () => {
    for (const changed of [
      { epoch: 4 }, { version: 2 }, { author: keyId(thief.publicKeys) }, { salt: flip(envelope.salt) }, { nonce: flip(envelope.nonce) }, { ct: flip(envelope.ct) },
      { sig: { ...envelope.sig, ed25519: flip(envelope.sig.ed25519) } }, { sig: { ...envelope.sig, mldsa65: flip(envelope.sig.mldsa65) } },
    ]) expect(() => open(changed)).toThrow('Signature');
    for (const name of ['projectId', 'objectType', 'objectId', 'field'] as const) expect(() => open({}, { ...field, [name]: 'x' })).toThrow('Signature');
    expect(() => open({}, field, newKey())).toThrow('key does not match');
    expect(() => open({}, field, projectKey, thief.publicKeys)).toThrow('Signature');
    expect(isEnvelopeSigned(envelope, field, hermes.publicKeys)).toBe(true);
  });

  it('must have exactly the known form', () => {
    for (const changed of [{ v: 2 }, { epoch: 0 }, { epoch: 1.5 }, { version: 0 }, { version: '1' }, { author: 'x' }, { author: 5 }, { salt: 'AA==' }, { nonce: '' }, { ct: 'AA==' }, { sig: null }, { sig: {} }, { sig: 'x' }]) {
      expect(() => parseEnvelope({ ...envelope, ...changed })).toThrow();
    }
    expect(() => parseEnvelope('plain text')).toThrow('Expected an encrypted envelope');
    expect(() => parseEnvelope(null)).toThrow('Expected an encrypted envelope');
    expect(parseEnvelope({ ...envelope, extra: 'x' })).toEqual(envelope);
    expect(() => sealText('\ud800', field, 1, 1, projectKey, hermes)).toThrow('Unicode');
  });

  it('never reuse salt, nonce or ciphertext', () => {
    const again = sealText('Geheim 🔐 \ufeff', field, 1, 3, projectKey, hermes);
    for (const name of ['salt', 'nonce', 'ct'] as const) expect(again[name]).not.toBe(envelope[name]);
    expect(envelopeHash(again)).not.toBe(envelopeHash(envelope));
  });
});

describe('wrapped project keys', () => {
  const wrapped = wrapProjectKey(projectKey, 'p1', 2, hermes.publicKeys);

  it('open only for the recipient, project and epoch', () => {
    expect(unwrapProjectKey(wrapped, 'p1', 2, hermes)).toEqual(projectKey);
    expect(() => unwrapProjectKey(wrapped, 'p1', 2, thief)).toThrow();
    expect(() => unwrapProjectKey(wrapped, 'p2', 2, hermes)).toThrow();
    // An old key presented as a new one
    expect(() => unwrapProjectKey({ ...wrapped, epoch: 3 }, 'p1', 3, hermes)).toThrow();
    expect(() => unwrapProjectKey(wrapProjectKey(Buffer.alloc(16), 'p1', 2, hermes.publicKeys), 'p1', 2, hermes)).toThrow('key length');
  });
});

describe('chain', () => {
  const add = (head: ChainHead, author: KeyPair = hermes, kind = 'ticket.create'): ChainEntry =>
    appendEntry(head, { projectId: 'p1', epoch: 1, time: 1000, operationId: `op-${String(head.seq)}`, changes: [{ kind, objectId: 't1', sealed: { title: 'aa' }, plain: { column: 'bb' } }] }, author);
  const first = add(EMPTY_CHAIN);
  const one = verifyEntry(EMPTY_CHAIN, first, 'p1', hermes.publicKeys);
  const second = add(one);

  it('links entries and accepts them after transport', () => {
    expect(verifyEntry(one, JSON.parse(JSON.stringify(second)) as ChainEntry, 'p1', hermes.publicKeys)).toEqual({ seq: 2, hash: entryHash(second) });
  });

  it('notices missing, repeated, reordered and foreign entries', () => {
    expect(() => verifyEntry(EMPTY_CHAIN, second, 'p1', hermes.publicKeys)).toThrow('missing');
    expect(() => verifyEntry(one, first, 'p1', hermes.publicKeys)).toThrow('missing');
    expect(() => verifyEntry(one, add({ seq: 1, hash: entryHash(add(EMPTY_CHAIN)) }), 'p1', hermes.publicKeys)).toThrow('missing');
    expect(() => verifyEntry(one, second, 'p2', hermes.publicKeys)).toThrow('another project');
    expect(() => verifyEntry(one, second, 'p1', undefined)).toThrow('unknown member');
    expect(() => verifyEntry(one, second, 'p1', thief.publicKeys)).toThrow('unknown member');
    expect(() => verifyEntry(one, { ...second, changes: [] }, 'p1', hermes.publicKeys)).toThrow('without a change');
    expect(() => verifyEntry(one, { ...second, v: 2 as 1 }, 'p1', hermes.publicKeys)).toThrow('version');
  });

  it('signs every part', () => {
    const [change] = second.changes;
    for (const changed of [
      { epoch: 2 }, { time: 1 }, { operationId: 'x' }, { changes: [{ ...change, kind: 'x' }] }, { changes: [{ ...change, objectId: 'x' }] },
      { changes: [{ ...change, sealed: { title: 'x' } }] }, { changes: [{ ...change, plain: {} }] }, { changes: [{ ...change, refers: { seq: 1, hash: 'x' } }] },
      { changes: [change, change] },
    ]) expect(() => verifyEntry(one, { ...second, ...changed } as ChainEntry, 'p1', hermes.publicKeys)).toThrow('Signature');
  });

  it('commits to readable values without revealing them', () => {
    const context = { projectId: 'p1', objectId: 't1', field: 'column' };
    const { opening, commitment } = commit('done', context);
    expect(openingHash(opening, context)).toBe(commitment);
    expect(openingHash({ ...opening, value: 'backlog' }, context)).not.toBe(commitment);
    expect(openingHash(opening, { ...context, objectId: 't2' })).not.toBe(commitment);
    expect(commit('done', context).commitment).not.toBe(commitment);
  });
});

describe('member lists', () => {
  const member = (agentId: string, pair: KeyPair): Member => ({ agentId, name: agentId, keys: pair.publicKeys });
  const wrapped = wrapProjectKey(projectKey, 'p1', 1, hermes.publicKeys);
  const list = signMemberList({ projectId: 'p1', epoch: 1, members: [member('o', owner), member('h', hermes)], wrapped: [wrapped] }, null, owner);
  const next = (values: Partial<{ epoch: number; members: Member[] }>, signer = owner): MemberList =>
    signMemberList({ projectId: 'p1', epoch: 1, members: [...list.members], wrapped: [], ...values }, list, signer);
  const check = (value: MemberList, before: MemberList | null = list) => (): void => { verifyMemberList(value, before, 'p1', owner.publicKeys); };

  it('are accepted from the owner in order', () => {
    expect(check(list, null)).not.toThrow();
    expect(check(JSON.parse(JSON.stringify(list)) as MemberList, null)).not.toThrow();
    expect(check(next({ members: [...list.members, member('n', thief)] }))).not.toThrow();
    expect(check(next({ epoch: 2, members: [member('o', owner)] }))).not.toThrow();
    expect(memberListHash(list)).toHaveLength(64);
  });

  it('are refused when forged, out of order or unsafe', () => {
    expect(check(next({}, thief))).toThrow('owner');
    expect(check({ ...list, members: [member('t', thief)] }, null)).toThrow('owner');
    expect(check({ ...list, encrypted: false as unknown as true }, null)).toThrow('Unknown kind');
    expect(check({ ...list, v: 2 as unknown as 1 }, null)).toThrow('Unknown kind');
    expect(() => { verifyMemberList(list, null, 'p2', owner.publicKeys); }).toThrow('another project');
    expect(check(list)).toThrow('does not follow');
    expect(check(next({}), null)).toThrow('does not follow');
    expect(check({ ...next({}), prev: 'x' })).toThrow('owner');
    expect(check(next({ epoch: 3 }))).toThrow('epoch');
    expect(check(next({ members: [member('h', hermes), member('o', owner), member('h', thief)] }))).toThrow('twice');
    expect(check(next({ members: [member('h', hermes), member('o', owner), member('x', hermes)] }))).toThrow('twice');
    expect(check(next({ members: [member('o', owner)] }))).toThrow('new epoch');
    // Same agent with other keys: the old ones are gone as well
    expect(check(next({ members: [member('o', owner), member('h', thief)] }))).toThrow('new epoch');
  });

  it('name the only valid wrapped keys', () => {
    expect(isListedKey(list, wrapped)).toBe(true);
    expect(isListedKey(list, wrapProjectKey(newKey(), 'p1', 1, hermes.publicKeys))).toBe(false);
    expect(isListedKey(list, { ...wrapped, epoch: 2 })).toBe(false);
    expect(wrappedKeyHash(wrapped)).toHaveLength(64);
  });
});

describe('pairing', () => {
  const code = { server: 'https://board.example.com', serverKey: 'e'.repeat(64), owner: keyId(owner.publicKeys), pairingId: 'pair-1', secret: newPairingSecret() };
  const [agentNonce, ownerNonce] = [newPairingNonce(), newPairingNonce()];

  it('passes everything in one line without spaces', () => {
    const line = formatPairingCode(code);
    expect(line).toMatch(/^ab1\.[\w-]+$/);
    expect(parsePairingCode(line)).toEqual(code);
    const broken = (values: object): string => formatPairingCode({ ...code, ...values });
    for (const text of ['', 'ab1.', 'ab1.xx', line.slice(4), broken({ owner: 'x' }), broken({ serverKey: 'x' }), broken({ serverKey: '' }), broken({ secret: 'AA==' }), broken({ server: 'file:///etc' }), broken({ server: 'x' }), broken({ pairingId: 5 }), `ab1.${Buffer.from('{}').toString('base64url')}`, `ab1.${Buffer.from('[]').toString('base64url')}`]) {
      expect(() => parsePairingCode(text)).toThrow();
    }
  });

  it('proves knowledge of the code for exactly these keys', () => {
    const commitment = pairingCommitment('pair-1', hermes.publicKeys, agentNonce);
    const proof = pairingProof(code.secret, 'pair-1', hermes.publicKeys, commitment);
    expect(isPairingProof(proof, code.secret, 'pair-1', hermes.publicKeys, commitment)).toBe(true);
    expect(isPairingProof(proof, code.secret, 'pair-1', thief.publicKeys, commitment)).toBe(false);
    expect(isPairingProof(proof, code.secret, 'pair-2', hermes.publicKeys, commitment)).toBe(false);
    expect(isPairingProof(proof, newPairingSecret(), 'pair-1', hermes.publicKeys, commitment)).toBe(false);
    expect(isPairingProof(proof, code.secret, 'pair-1', hermes.publicKeys, 'x')).toBe(false);
    expect(isPairingProof('short', code.secret, 'pair-1', hermes.publicKeys, commitment)).toBe(false);
    expect(pairingCommitment('pair-1', hermes.publicKeys, newPairingNonce())).not.toBe(commitment);
  });

  it('shows six digits that depend on both sides', () => {
    const number = (agent = hermes, by = owner, a = agentNonce, o = ownerNonce): string => pairingNumber('pair-1', agent.publicKeys, keyId(by.publicKeys), a, o);
    expect(number()).toMatch(/^\d{6}$/);
    expect(number()).toBe(number());
    const others = [number(thief), number(hermes, thief), number(hermes, owner, newPairingNonce()), number(hermes, owner, agentNonce, newPairingNonce())];
    expect(others.filter((other) => other === number()).length).toBeLessThan(2);
  });
});

it('a signature for one purpose is worthless for another', () => {
  const signature = sign('chain-entry', { a: 1 }, owner.secretKeys);
  expect(signature).not.toEqual(sign('member-list', { a: 1 }, owner.secretKeys));
});

describe('fixed vectors of format 1', () => {
  const vectors = JSON.parse(fs.readFileSync(new URL('../../fixtures/e2e-vectors.json', import.meta.url), 'utf8')) as {
    owner: KeyPair; agent: KeyPair; projectKey: string; field: FieldContext; text: string; envelope: Envelope; envelopeHash: string;
    wrapped: Parameters<typeof wrappedKeyHash>[0]; list: MemberList; listHash: string; entry: ChainEntry; entryHash: string;
    ownerChange: { before: PublicKeys; after: PublicKeys; line: unknown; approval: Signature; list: MemberList; listHash: string; entry: ChainEntry; entryHash: string };
    ownerChangeLost: { after: PublicKeys; entry: ChainEntry; hash: string };
    deleteSource: ChainEntry; deleteSourceHash: string;
    pairing: { id: string; agentNonce: string; ownerNonce: string; number: string };
  };
  const { agent, pairing } = vectors;

  it('stay readable', () => {
    expect(keyPairFromSecret(agent.secretKeys)).toEqual(agent);
    const key = unwrapProjectKey(vectors.wrapped, 'project-1', 1, agent);
    expect(toBase64(key)).toBe(vectors.projectKey);
    expect(openText(vectors.envelope, vectors.field, key, agent.publicKeys)).toBe(vectors.text);
    expect(envelopeHash(vectors.envelope)).toBe(vectors.envelopeHash);
    verifyMemberList(vectors.list, null, 'project-1', vectors.owner.publicKeys);
    expect(memberListHash(vectors.list)).toBe(vectors.listHash);
    expect(isListedKey(vectors.list, vectors.wrapped)).toBe(true);
    expect(verifyEntry(EMPTY_CHAIN, vectors.entry, 'project-1', agent.publicKeys)).toEqual({ seq: 1, hash: vectors.entryHash });
    const { deleteSource } = vectors;
    expect(verifyEntry({ seq: 7, hash: deleteSource.prev }, deleteSource, 'project-1', vectors.owner.publicKeys)).toEqual({ seq: 8, hash: vectors.deleteSourceHash });
    expect(() => verifyEntry({ seq: 7, hash: deleteSource.prev }, { ...deleteSource, changes: [{ ...deleteSource.changes[0] as ChainEntry['changes'][number], parentId: 'another-project' }] }, 'project-1', vectors.owner.publicKeys)).toThrow();
    expect(pairingNumber(pairing.id, agent.publicKeys, keyId(vectors.owner.publicKeys), pairing.agentNonce, pairing.ownerNonce)).toBe(pairing.number);
    const { before, after, line, approval, list, listHash, entry, entryHash } = vectors.ownerChange;
    expect(formerOwners(after, line)).toEqual([before]);
    expect(isOwnerChangeSigned(approval, before, after, [before])).toBe(true);
    verifyMemberList(list, null, 'project-1', after);
    expect(memberListHash(list)).toBe(listHash);
    expect(verifyEntry({ seq: 1, hash: entry.prev }, entry, 'project-1', after)).toEqual({ seq: 2, hash: entryHash });
    const { ownerChangeLost: lost } = vectors;
    expect(verifyEntry({ seq: 1, hash: lost.entry.prev }, parseEntry(lost.entry), 'project-1', lost.after)).toEqual({ seq: 2, hash: lost.hash });
  });

  it('stay readable: what follows a restored backup', () => {
    const { restored, owner } = vectors as unknown as { owner: KeyPair; restored: Record<'closing' | 'withEpochs' | 'purged', { entry: ChainEntry; hash: string }> & Record<'unblock' | 'restart' | 'directory', { value: Encodable; signature: Signature }> };
    for (const { entry, hash } of [restored.closing, restored.withEpochs, restored.purged]) {
      const parsed = parseEntry(entry);
      expect([entryHash(parsed), isEntrySigned(parsed, owner.publicKeys)]).toEqual([hash, true]);
    }
    expect(restored.closing.entry.changes[0]?.closing?.purges.every((order) => isEntrySigned(order, owner.publicKeys))).toBe(true);
    for (const [purpose, { value, signature }, keys] of [['agent-unblock', restored.unblock, owner], ['access-restart', restored.restart, agent], ['project-directory', restored.directory, owner]] as const) {
      expect(isSigned(purpose, value, signature, keys.publicKeys)).toBe(true);
    }
    expect(parseDirectory(restored.directory.value)).toEqual(restored.directory.value);
  });
});
