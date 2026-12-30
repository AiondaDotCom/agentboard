import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { applyAccess, emptyAccess, type OwnerLine, type PlaceOf } from '../../../src/e2e/access.js';
import { blockHash } from '../../../src/e2e/block.js';
import { newKey } from '../../../src/e2e/cipher.js';
import { parseDirectory } from '../../../src/e2e/directory.js';
import { toBase64, type Encodable } from '../../../src/e2e/encoding.js';
import { parseEntry, type ChainHead } from '../../../src/e2e/entry.js';
import { buildBoard, openEntry, type Step } from '../../../src/e2e/history.js';
import { generateKeyPair, isSigned, keyId, keyPairFromSecret, sign, type KeyPair, type PublicKeys, type Signature } from '../../../src/e2e/keys.js';
import { formerOwners, isOwnerChangeSigned } from '../../../src/e2e/owner-change.js';
import {
  formatPairingCode, isPairingProof, newPairingNonce, newPairingSecret, pairingCommitment, pairingNumber, pairingProof, parsePairingCode,
} from '../../../src/e2e/pairing.js';
import { unwrapProjectKey, wrapProjectKey, wrappedKeyHash, type WrappedKey } from '../../../src/e2e/wrapped-key.js';

const [owner, hermes, thief] = [generateKeyPair(), generateKeyPair(), generateKeyPair()];
const projectKey = newKey();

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
  const signature = sign('entry', { a: 1 }, owner.secretKeys);
  expect(signature).not.toEqual(sign('project-card', { a: 1 }, owner.secretKeys));
});

describe('fixed vectors', () => {
  interface Statement { value: Encodable; signature: Signature }
  const vectors = JSON.parse(fs.readFileSync(new URL('../../fixtures/e2e-vectors.json', import.meta.url), 'utf8')) as {
    owner: KeyPair; agent: KeyPair; projectKey: string; wrapped: WrappedKey; wrappedHash: string;
    ownerChange: { before: PublicKeys; after: PublicKeys; line: unknown; approval: Signature };
    statements: Record<'unblock' | 'restart' | 'directory', Statement>;
    pairing: { id: string; agentNonce: string; ownerNonce: string; number: string };
    project: {
      id: string; line: OwnerLine; keys: string[]; wrappedKeys: WrappedKey[]; head: ChainHead; board: unknown;
      entries: { entry: unknown; blocks: (string | null)[]; changes: { head: object; content?: object; file?: string }[] }[];
    };
  };
  const { agent, owner: signer, pairing, project, statements } = vectors;

  it('stay readable', () => {
    expect(keyPairFromSecret(agent.secretKeys)).toEqual(agent);
    expect(toBase64(unwrapProjectKey(vectors.wrapped, 'project-1', 1, agent))).toBe(vectors.projectKey);
    expect(wrappedKeyHash(vectors.wrapped)).toBe(vectors.wrappedHash);
    expect(pairingNumber(pairing.id, agent.publicKeys, keyId(signer.publicKeys), pairing.agentNonce, pairing.ownerNonce)).toBe(pairing.number);
    const { before, after, line, approval } = vectors.ownerChange;
    expect(formerOwners(after, line)).toEqual([before]);
    expect(isOwnerChangeSigned(approval, before, after, [before])).toBe(true);
    for (const [purpose, { value, signature }, keys] of [['agent-unblock', statements.unblock, signer], ['access-restart', statements.restart, agent], ['project-directory', statements.directory, signer]] as const) {
      expect(isSigned(purpose, value, signature, keys.publicKeys)).toBe(true);
    }
    expect(parseDirectory(statements.directory.value)).toEqual(statements.directory.value);
  });

  it('of a whole project in format 2 give the same board', () => {
    let access = emptyAccess(project.id, project.line[0]);
    const steps: Step[] = [];
    const placeOf: PlaceOf = (id) => steps.map(({ entry: { seq, blocks } }) => ({ seq, index: blocks.findIndex((block) => block.id === id) })).find(({ index }) => index >= 0);
    for (const { entry: given, blocks, changes } of project.entries) {
      const entry = parseEntry(given);
      const data = blocks.map((block) => (block === null ? null : Buffer.from(block, 'base64')));
      expect(entry.blocks.every(({ hash }, index) => data[index] === null || blockHash(data[index] as Buffer) === hash)).toBe(true);
      access = applyAccess(access, entry, project.line, placeOf);
      const opened = openEntry({ entry, blocks: data }, Buffer.from(project.keys[entry.epoch - 1] as string, 'base64'));
      expect(opened.content).toMatchObject({ changes: changes.map(({ head }) => ({ head })) });
      steps.push({ ...opened, access });
    }
    expect(access.head).toEqual(project.head);
    const hashes = project.wrappedKeys.map(wrappedKeyHash);
    expect([...access.wrappedKeys.values()].every((hash) => hashes.includes(hash))).toBe(true);
    for (const wrapped of project.wrappedKeys.filter(({ recipient }) => recipient === keyId(agent.publicKeys))) {
      expect(toBase64(unwrapProjectKey(wrapped, project.id, wrapped.epoch, agent))).toBe(project.keys[wrapped.epoch - 1]);
    }
    const { columns, texts, tickets, refused } = buildBoard(project.id, project.line[0], steps);
    expect({ columns, texts, tickets: [...tickets.values()], refused: [...refused.keys()] }).toEqual(project.board);
  });
});
