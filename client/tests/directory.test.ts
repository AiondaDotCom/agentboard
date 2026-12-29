import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DIRECTORY_PURPOSE, type Decided, type ProjectDirectory } from '../../src/e2e/directory.js';
import type { Encodable } from '../../src/e2e/encoding.js';
import { keyId, sign, type KeyPair } from '../../src/e2e/keys.js';
import { Directory } from '../src/directory.js';
import type { Workspace } from '../src/project.js';
import { TestServer } from './server.js';

let server: TestServer;
let owner: Workspace;
beforeEach(async () => {
  server = await new TestServer().start();
  owner = await server.owner();
});
afterEach(() => server.stop());

const ID = 'readable-project';
const fresh = (workspace = owner): Directory => new Directory(workspace.api, workspace.store, workspace.identity);

describe('an unexpected name', () => {
  it('needs a person, also if the answer to an own rename arrives later', async () => {
    const directory = fresh();
    await directory.allow({ id: ID, name: 'A' });
    await directory.choose({ id: ID, name: 'B' });
    await directory.seen([{ id: ID, name: 'C' }]);
    expect(directory.reason(ID)).toMatch(/has called it "C"/);
    await directory.renamed({ id: ID, name: 'B' });
    expect(directory.reason(ID)).toMatch(/has called it "C"/);
    expect(fresh().isAgreed({ id: ID, name: 'B' })).toBe(false);
    await directory.allow({ id: ID, name: 'B' });
    expect(directory.reason(ID)).toBeUndefined();
  });

  it('is none if the server only showed the own rename early', async () => {
    const directory = fresh();
    await directory.allow({ id: ID, name: 'A' });
    await directory.seen([{ id: ID, name: 'B' }]);
    await directory.choose({ id: ID, name: 'B' });
    await directory.renamed({ id: ID, name: 'B' });
    await directory.renamed({ id: ID, name: 'D' });
    expect(directory.reason(ID)).toBeUndefined();
  });
});

describe('signing', () => {
  it('counts here from the moment the server has confirmed it, and says so if the server does not show it', async () => {
    let isStored = false;
    server.tamper = (req, answer): unknown => {
      if (!req.path.endsWith('/directory')) return answer;
      if (req.method === 'PUT') isStored = true;
      return req.method === 'GET' && isStored ? { directory: null } : answer;
    };
    await expect(fresh().sign({ [ID]: 'encrypted' })).rejects.toThrow(/confirms a project directory and does not show it/);
    expect(fresh().isEncrypted(ID)).toBe(true);
    server.tamper = undefined;
    await fresh().sign({ [ID]: 'encrypted' });
    expect((await fresh().load())?.projects).toEqual({ [ID]: 'encrypted' });
  });
});

describe('what earlier keys of the owner have decided', () => {
  const decided: Record<string, Decided> = { 'lost-project': { as: 'uncheckable', of: null }, 'old-project': { as: 'target', of: 'chosen-by-thief' } };
  const signedBy = ({ publicKeys, secretKeys }: KeyPair): object => {
    const directory: ProjectDirectory = { v: 1, owner: keyId(publicKeys), version: 7, projects: { 'old-secret': 'encrypted', 'old-gone': 'deleted', 'old-open': 'plain' }, decided };
    return { directory, signature: sign(DIRECTORY_PURPOSE, directory as unknown as Encodable, secretKeys) };
  };

  it.each([true, false])('does not count any more, only what is encrypted or deleted does (known here before: %s)', async (isKnown) => {
    const former = server.foreignKeys();
    const { identity, store, api } = owner;
    if (isKnown) store.write('directory.json', signedBy(former));
    const directory = new Directory(api, store, { ...identity, former: [former.publicKeys] });
    let isSigned = false;
    server.tamper = (req, answer): unknown => {
      if (!req.path.endsWith('/directory')) return answer;
      if (req.method === 'PUT') isSigned = true;
      return req.method === 'GET' && !isSigned ? signedBy(former) : answer;
    };
    const found = await directory.load();
    expect(found?.decided).toBeUndefined();
    expect(directory.decided).toEqual({});
    expect(directory.isGivenUp('lost-project')).toBe(false);
    await directory.sign({});
    expect(await directory.load()).toEqual({ v: 1, owner: keyId(identity.owner), version: 1, projects: { 'old-secret': 'encrypted', 'old-gone': 'deleted' } });
  });
});
