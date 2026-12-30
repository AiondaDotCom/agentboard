import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createE2eRoutes } from '../../../src/api/routes/e2e.js';
import { AgentboardDB } from '../../../src/db/database.js';
import { DIRECTORY_PURPOSE, downgraded, parseDirectory, takenBack, type Decided, type ProjectDirectory, type ProjectMode } from '../../../src/e2e/directory.js';
import type { Encodable } from '../../../src/e2e/encoding.js';
import { generateKeyPair, keyId, sign } from '../../../src/e2e/keys.js';
import { BoardService } from '../../../src/services/board.service.js';

const ADMIN_KEY = 'a'.repeat(40);
const owner = generateKeyPair();
const stranger = generateKeyPair();

let db: AgentboardDB;
let service: BoardService;
let app: express.Express;
let person: object;
let agent: object;

const directory = (version: number, projects: Record<string, ProjectMode> = {}, keys = owner): ProjectDirectory => ({ v: 1, owner: keyId(keys.publicKeys), version, projects });
const signed = (value: ProjectDirectory, keys = owner, purpose = DIRECTORY_PURPOSE): object => ({ directory: value, signature: sign(purpose, value as unknown as Encodable, keys.secretKeys) });
const put = async (body: object, headers = person): Promise<request.Response> => request(app).put('/api/e2e/directory').set(headers).send(body);
const get = async (headers = agent): Promise<request.Response> => request(app).get('/api/e2e/directory').set(headers);

beforeEach(() => {
  db = new AgentboardDB(':memory:');
  service = new BoardService(db);
  service.applyEnvironmentKeys({ admin: ADMIN_KEY });
  service.e2e.setOwner(owner.publicKeys);
  person = { Cookie: `agentboard_session=${service.signIn(ADMIN_KEY) ?? ''}` };
  agent = { 'X-Api-Key': service.createAgent('worker').apiKey };
  app = express();
  app.use(express.json());
  app.use('/api/e2e', createE2eRoutes(service));
});

afterEach(() => { db.close(); });

describe('project directory', () => {
  it('is stored for the owner and handed out to agents unchanged', async () => {
    expect((await get()).body).toEqual({ directory: null });
    const first = signed(directory(1, { 'project-b': 'plain', 'project-a': 'encrypted' }));
    expect((await put(first)).status).toBe(200);
    expect((await put(first)).status).toBe(200);
    expect((await get()).body).toEqual(first);
    expect(service.getAllAuditEntries(20).filter(({ path }) => path.includes('directory'))).toHaveLength(1);
  });

  it('is changed only by a person, and only with the signature of the owner', async () => {
    expect((await put(signed(directory(1)), agent)).status).toBe(403);
    expect((await get({})).status).toBe(401);
    for (const forged of [signed(directory(1), stranger), signed(directory(1, {}, stranger), stranger), signed(directory(1), owner, 'entry'), { directory: directory(1) }]) {
      expect((await put(forged)).status).toBe(400);
    }
    expect((await get()).body).toEqual({ directory: null });
  });

  it('never goes back and never makes an encrypted project readable', async () => {
    await put(signed(directory(3, { 'project-a': 'encrypted', 'project-b': 'plain' })));
    expect(await put(signed(directory(3, {}))).then(({ status, body }) => [status, (body as { code: string }).code])).toEqual([409, 'directory_outdated']);
    expect((await put(signed(directory(2, { 'project-a': 'encrypted' })))).status).toBe(409);
    expect((await put(signed(directory(4, { 'project-a': 'plain' })))).status).toBe(400);
    expect((await put(signed(directory(4, { 'project-b': 'plain' })))).status).toBe(400);
    expect((await put(signed(directory(4, { 'project-a': 'encrypted' })))).status).toBe(200);
  });

  it('says that a readable project is gone only once it is, and forgets its name', async () => {
    const { id } = service.createProject('Secret name');
    const named = { ...directory(1, { [id]: 'plain' }), names: { [id]: 'Secret name' } };
    expect((await put(signed(named))).status).toBe(200);
    expect((await put(signed({ ...named, version: 2, names: { [id]: 'Other name' } }))).status).toBe(200);
    const gone = signed(directory(3, { [id]: 'deleted' }));
    expect((await put(gone)).status).toBe(409);
    service.deleteProject(id, null);
    expect((await put(gone)).status).toBe(409);
    service.purgeProject(id, service.getDeletedProjects()[0]?.deletionId);
    const scrub = vi.spyOn(db, 'scrubIfPending');
    expect((await put(gone)).status).toBe(200);
    expect(scrub).toHaveReturnedWith(true);
    expect(JSON.stringify((await get()).body)).not.toMatch(/name/);
    // It does not come back, neither readable nor encrypted
    for (const projects of [{}, { [id]: 'plain' }, { [id]: 'encrypted' }] as Record<string, ProjectMode>[]) expect((await put(signed(directory(4, projects)))).status).toBe(400);
    expect((await put(signed(directory(4, { [id]: 'deleted', 'project-a': 'plain' })))).status).toBe(200);
    expect(() => parseDirectory({ ...directory(1, { [id]: 'deleted' }), names: { [id]: 'Secret name' } })).toThrow(/invalid name/);
  });

  it('is refused if anything in it is malformed', () => {
    const good = directory(1, { 'project-a': 'plain' });
    expect(parseDirectory({ ...good, extra: 1 })).toEqual(good);
    const named = { ...good, names: { 'project-a': 'Website' } };
    expect(parseDirectory(named)).toEqual(named);
    expect(parseDirectory({ ...good, names: {} })).toEqual(good);
    for (const names of [null, 'x', { 'project-a': 1 }, { 'project-a': 'x'.repeat(1001) }, { 'project-b': 'Unknown' }]) expect(() => parseDirectory({ ...good, names })).toThrow(/project directory/);
    expect(() => parseDirectory({ ...directory(1, { 'project-a': 'encrypted' }), names: { 'project-a': 'Secret' } })).toThrow(/invalid name/);
    const many = Object.fromEntries(Array.from({ length: 10_001 }, (_, index) => [`project-${String(index)}`, 'plain']));
    for (const wrong of [null, { ...good, v: 2 }, { ...good, owner: 'x' }, { ...good, owner: 1 }, { ...good, version: 0 }, { ...good, version: 1.5 }, { ...good, projects: null }, { ...good, projects: 'x' },
      { ...good, projects: { 'a/b': 'plain' } }, { ...good, projects: { 'project-a': 'readable' } }, { ...good, projects: many }]) {
      expect(() => parseDirectory(wrong), JSON.stringify(wrong)?.slice(0, 80)).toThrow(/project directory/);
    }
    expect(downgraded(directory(1, { 'project-a': 'encrypted', 'project-b': 'plain' }), directory(2))).toEqual(['project-a']);
  });
});

it('shows agents the events they missed in readable projects', async () => {
  service.createProject('Readable');
  const { body } = await request(app).get('/api/e2e/events').set(agent) as { body: { id: number; kind: string }[] };
  expect(body[0]).toMatchObject({ kind: 'project_created' });
  expect((await request(app).get(`/api/e2e/events?before=${String(body[0]?.id)}`).set(agent)).body).toHaveLength(body.length - 1);
  expect((await request(app).get('/api/e2e/events?before=x').set(agent)).status).toBe(400);
  expect((await request(app).get('/api/e2e/events')).status).toBe(401);
});

describe('decisions after a restore', () => {
  const [a, b, c] = ['project-a', 'project-b', 'project-c'] as const;
  const decided = (decisions: Record<string, Decided>): ProjectDirectory => ({ ...directory(1), decided: decisions });

  it('are sorted, so that everyone signs and checks the same bytes', () => {
    const none: Decided = { as: 'uncheckable', of: null };
    expect(Object.keys(parseDirectory(decided({ [b]: none, [a]: none, [c]: none })).decided ?? {})).toEqual([a, b, c]);
  });

  it('end with the keys that signed them, unlike what is encrypted: a thief could have decided anything', async () => {
    const none: Decided = { as: 'uncheckable', of: null };
    const known = { [a]: 'encrypted' } as const;
    expect((await put(signed({ ...directory(5, known), decided: { [b]: none } }))).status).toBe(200);
    expect((await put(signed(directory(6, known)))).status).toBe(400);
    vi.spyOn(service.e2e, 'requireOwner').mockReturnValue(stranger.publicKeys);
    expect((await put(signed(directory(1, {}, stranger), stranger))).status).toBe(400);
    expect((await put(signed(directory(1, known, stranger), stranger))).status).toBe(200);
    vi.restoreAllMocks();
  });

  it('stay, except that the owner can choose another target', () => {
    const uncheckable: Decided = { as: 'uncheckable', of: null };
    const givenUp = (of: string): Decided => ({ as: 'givenUp', of });
    const target = (of: string): Decided => ({ as: 'target', of });
    const isTakenBack = (before: Decided, after?: Decided): boolean => takenBack(decided({ [a]: before }), after === undefined ? directory(2) : decided({ [a]: after })).length > 0;
    expect([target(c), undefined, uncheckable].map((after) => isTakenBack(target(b), after))).toEqual([false, true, true]);
    expect([givenUp(b), givenUp(c), undefined].map((after) => isTakenBack(givenUp(b), after))).toEqual([false, true, true]);
    expect([uncheckable, givenUp(b), target(b), undefined].map((after) => isTakenBack(uncheckable, after))).toEqual([false, false, true, true]);
  });
});
