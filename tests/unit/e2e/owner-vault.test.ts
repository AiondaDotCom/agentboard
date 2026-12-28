import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { createE2eRoutes } from '../../../src/api/routes/e2e.js';
import { AgentboardDB } from '../../../src/db/database.js';
import type { Encodable } from '../../../src/e2e/encoding.js';
import { generateKeyPair, sign, type Signature } from '../../../src/e2e/keys.js';
import type { OwnerVault } from '../../../src/e2e/vault.js';
import { BoardService } from '../../../src/services/board.service.js';
import { exampleVault, secretsOf } from './example-vault.js';

const ADMIN_KEY = 'a'.repeat(40);
const owner = generateKeyPair();
const stranger = generateKeyPair();

let dir: string;
let db: AgentboardDB;
let service: BoardService;
let app: express.Express;
let person: { Cookie: string };

const signed = (vault: OwnerVault, keys = owner, purpose = 'owner-vault'): { vault: OwnerVault; signature: Signature } =>
  ({ vault, signature: sign(purpose, vault as unknown as Encodable, keys.secretKeys) });
const put = async (body: object | undefined, headers: object = person): Promise<request.Response> => request(app).put('/api/e2e/owner/vault').set(headers).send(body);
const get = async (headers: object = person): Promise<request.Response> => request(app).get('/api/e2e/owner/vault').set(headers);
const auditOf = (): string[] => service.getAllAuditEntries(100).map(({ method, path: resource, requestBody }) => `${method} ${resource}${requestBody}`).filter((line) => line.includes('vault'));
const fileContent = (): string => fs.readdirSync(dir).map((name) => fs.readFileSync(path.join(dir, name), 'latin1')).join('');

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentboard-vault-'));
  db = new AgentboardDB(path.join(dir, 'board.db'));
  service = new BoardService(db);
  service.applyEnvironmentKeys({ admin: ADMIN_KEY });
  service.e2e.setOwner(owner.publicKeys);
  person = { Cookie: `agentboard_session=${service.signIn(ADMIN_KEY) ?? ''}` };
  app = express();
  app.use(express.json({ limit: '12mb' }));
  app.use('/api/e2e', createE2eRoutes(service));
});

afterEach(() => {
  vi.restoreAllMocks();
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('protected keys of the owner', () => {
  it('are stored for a signed-in person and handed out unchanged', async () => {
    const first = signed(exampleVault(1));
    expect((await get()).body).toEqual({ vault: null });
    expect((await put({ ...first, vault: { ...first.vault, note: 'dropped' }, signature: { ...first.signature, note: 'dropped' } })).status).toBe(200);
    const answer = await get();
    expect(answer.body).toEqual(first);
    expect(answer.headers['cache-control']).toBe('no-store');
    expect(new BoardService(db).ownerVault.read()).toEqual(first);
    expect(auditOf()).toEqual(['CREATE owner vault 1']);
    expect(db.getBoardEvents()).toEqual([]);
  });

  it('are out of reach for agents and strangers', async () => {
    const first = signed(exampleVault(1));
    const agent = { 'X-Api-Key': service.createAgent('Hermes').apiKey };
    for (const [headers, status] of [[agent, 403], [{}, 401], [{ Cookie: 'agentboard_session=wrong' }, 401]] as const) {
      expect((await put(first, headers)).status).toBe(status);
      expect((await get(headers)).status).toBe(status);
    }
    expect(service.ownerVault.read()).toEqual({ vault: null });
  });

  it('are replaced as a whole, with a warning and without leftovers on disk', async () => {
    const [first, second] = [signed(exampleVault(1)), signed(exampleVault(5, 2))];
    await put(first);
    expect(fileContent()).toContain(first.vault.phrase.share);
    expect((await put(second)).status).toBe(200);
    expect((await get()).body).toEqual(second);
    expect(auditOf().sort()).toEqual(['CREATE owner vault 1', 'REPLACE owner vault 5']);
    expect(db.getBoardEvents()).toMatchObject([{ kind: 'owner_vault_replaced', detail: '5' }]);
    for (const secret of secretsOf(first.vault).filter((text) => text !== 'Secret laptop')) expect(fileContent()).not.toContain(secret);
  });

  it('need the signature of the stored owner, not only a session', async () => {
    const first = signed(exampleVault(1));
    await put(first);
    const next = exampleVault(2);
    const { signature } = signed(next);
    for (const body of [
      signed(next, stranger), signed(next, owner, 'pairing-approval'), { vault: next }, { vault: next, signature: null },
      { vault: next, signature: { ...signature, mldsa65: signed(next, stranger).signature.mldsa65 } },
      { vault: { ...next, number: 3 }, signature }, { vault: { ...next, phrase: first.vault.phrase }, signature },
    ]) {
      const { status, text } = await put(body);
      expect(status).toBe(400);
      expect(text).toMatch(/not signed by the owner/);
      for (const secret of secretsOf(next)) expect(text).not.toContain(secret);
    }
    expect((await get()).body).toEqual(first);
  });

  it('refuse malformed and oversized data without repeating it', async () => {
    const vault = exampleVault(1);
    for (const wrong of [
      { ...vault, number: 0 }, { ...vault, phrase: undefined }, { ...vault, passkeys: [{ ...vault.passkeys[0], share: 'plain-share' }] },
      exampleVault(1, 21), exampleVault(1, 1, 101), null, 'text',
    ]) {
      const { status, text } = await put({ vault: wrong, signature: {} });
      expect(status).toBe(400);
      expect(text).not.toContain('plain-share');
      for (const secret of secretsOf(vault)) expect(text).not.toContain(secret);
    }
    expect((await put(undefined)).status).toBe(400);
    expect(service.ownerVault.read()).toEqual({ vault: null });
    const largest = signed(exampleVault(1, 20, 100));
    expect((await put(largest)).status).toBe(200);
    expect((await get()).body).toEqual(largest);
  });

  it('take only one that follows from the current one, whatever its number', async () => {
    const [id, next] = ['1'.repeat(32), '2'.repeat(32)];
    const split = (number: number, own: string, previous: string[]): OwnerVault => ({ ...exampleVault(number), id: own, previous, owners: ['a'.repeat(64)] });
    expect((await put(signed(split(1, id, [])))).status).toBe(200);
    expect((await put(signed(split(5, next, [])))).body).toMatchObject({ code: 'vault_outdated' });
    expect((await put(signed(split(5, next, [id])))).status).toBe(200);
  });

  it('take only a higher number, so exactly one of two computers wins', async () => {
    await put(signed(exampleVault(3)));
    const answers = await Promise.all([put(signed(exampleVault(4))), put(signed(exampleVault(4)))]);
    expect(answers.map(({ status }) => status).sort()).toEqual([200, 409]);
    expect(answers.find(({ status }) => status === 409)?.body).toMatchObject({ code: 'vault_outdated' });
    expect((await put(signed(exampleVault(2)))).body).toMatchObject({ code: 'vault_outdated' });
    expect(auditOf()).toHaveLength(2);
  });

  it('count a repeated request as success, once', async () => {
    await put(signed(exampleVault(1)));
    const second = exampleVault(2);
    // A new signature of the same vault may have other bytes
    for (const body of [signed(second), signed(second)]) expect((await put(body)).status).toBe(200);
    expect(auditOf()).toHaveLength(2);
    expect(db.getBoardEvents()).toHaveLength(1);
  });

  it('stay as they are when saving fails halfway', async () => {
    const first = signed(exampleVault(1));
    await put(first);
    const setSetting = db.setSetting.bind(db);
    vi.spyOn(db, 'setSetting').mockImplementation((key, value) => {
      if (key === 'scrub_pending') throw new Error('disk full');
      setSetting(key, value);
    });
    expect((await put(signed(exampleVault(2)))).status).toBe(500);
    expect((await get()).body).toEqual(first);
    expect(auditOf()).toHaveLength(1);
  });

  it('need an owner first', async () => {
    const fresh = new AgentboardDB(':memory:');
    const { ownerVault } = new BoardService(fresh);
    expect(ownerVault.read()).toEqual({ vault: null });
    expect(() => { ownerVault.replace(signed(exampleVault(1))); }).toThrow(expect.objectContaining({ name: 'ConflictError', message: expect.stringMatching(/not set up/) as string }) as Error);
    fresh.close();
  });
});
