import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type * as Access from '../../src/e2e/access.js';
import { applyAccess } from '../../src/e2e/access.js';
import type { Entry } from '../../src/e2e/entry.js';
import { DEFAULT_COLUMNS } from '../../src/types.js';
import { Chain } from '../src/chain.js';
import { checkTips } from '../src/past.js';
import { Workspace } from '../src/project.js';
import { openKeys } from '../src/reading.js';
import { TestServer } from './server.js';

vi.mock('../../src/e2e/access.js', async (original) => {
  const access = await original<typeof Access>();
  return { ...access, applyAccess: vi.fn(access.applyAccess) };
});

let server: TestServer;
beforeEach(async () => { server = await new TestServer().start(); });
afterEach(() => server.stop());

it('Viele Verläufe mit gemeinsamem Anfang: each entry is checked once, and a damaged one ends only what follows it', async () => {
  const owner = await server.owner();
  const project = await owner.create('Shared', '', DEFAULT_COLUMNS);
  const { id } = project;
  for (let count = 0; count < 6; count++) await project.createTicket({ title: String(count) });
  const base = server.backup();
  const start = project.state.head.seq;
  const main = owner.store.entries(id);
  const tips: Entry[][] = [];
  for (let count = 0; count < 5; count++) {
    owner.store.shorten(id, start, () => undefined);
    server.replace(base);
    const other = await new Workspace(owner.identity, owner.store).open(id);
    await other.createTicket({ title: `One of ${String(count)}` });
    await other.createTicket({ title: `Two of ${String(count)}` });
    tips.push(owner.store.entries(id).slice(start));
  }
  const chain = Chain.start(id, owner.identity).with(main);
  vi.mocked(applyAccess).mockClear();
  const reach = checkTips([...main, ...tips.flat()], chain);
  const reached = tips.map((tip) => reach([...main, ...tip]));
  // The common part has not been checked again
  expect(applyAccess).toHaveBeenCalledTimes(tips.flat().length);
  reached.forEach(({ entries, access }, index) => {
    const whole = [...main, ...tips[index] ?? []];
    expect(entries).toEqual(whole);
    expect(access).toEqual(Chain.start(id, owner.identity).with(whole).access);
  });

  const [first, second] = tips[0] as [Entry, Entry];
  const broken = { ...first, time: first.time + 1 };
  expect(checkTips([...main, broken, second], chain)([...main, broken, second]).entries).toHaveLength(start);
  expect(reach([first, second]).entries).toHaveLength(start + 2);
  expect(checkTips([first, second], chain.until(start - 1))([first, second]).entries).toHaveLength(0);
});

it('a damaged project key opens nothing, and says so', async () => {
  const owner = await server.owner();
  const { id } = await owner.create('Keys', '', DEFAULT_COLUMNS);
  const [key] = (await owner.open(id)).past.keys();
  if (key === undefined) throw new Error('No key');
  const opens = (projectId: string, given: typeof key): boolean => openKeys(projectId, [given], owner.identity).size > 0;
  expect(opens(id, key)).toBe(true);
  expect(opens('another-project', key)).toBe(false);
  expect(opens(id, { ...key, recipient: 'somebody' })).toBe(false);
  // Another copy may have it undamaged
  expect(openKeys(id, [{ ...key, epoch: 2 }, key], owner.identity)).toEqual(new Map([[1, [expect.any(Uint8Array)]]]));
});
