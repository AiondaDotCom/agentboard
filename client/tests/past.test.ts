import { afterEach, beforeEach, expect, it } from 'vitest';
import { DEFAULT_COLUMNS } from '../../src/types.js';
import { checkTips, opens, readHistory } from '../src/past.js';
import { Workspace } from '../src/project.js';
import type { LocalEntry } from '../src/store.js';
import { TestServer } from './server.js';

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
  /** Counted whenever its content is looked at. */
  let checks = 0;
  const counted = ({ entry, contents }: LocalEntry): LocalEntry => ({ entry, get contents(): LocalEntry['contents'] { checks++; return contents; } });
  const main = owner.store.entries(id).map(counted);
  const tips: LocalEntry[][] = [];
  for (let count = 0; count < 5; count++) {
    owner.store.shorten(id, start, () => undefined);
    server.replace(base);
    const other = await new Workspace(owner.identity, owner.store).open(id);
    await other.createTicket({ title: `One of ${String(count)}` });
    await other.createTicket({ title: `Two of ${String(count)}` });
    tips.push(owner.store.entries(id).slice(start).map(counted));
  }
  const reach = checkTips(id, [...main, ...tips.flat()], main, owner.identity);
  for (const tip of tips) {
    const { state, length } = reach([...main, ...tip]);
    expect(length).toBe(start + 2);
    expect(state).toEqual(readHistory(id, [...owner.store.entries(id).slice(0, start), ...tip.map(({ entry, contents }) => ({ entry, contents }))], [], owner.identity).state);
  }
  // `toEqual` above has read each of the others once more, the common part has not been read again
  expect(checks).toBe(main.length + tips.flat().length * 2);

  const [first, second] = tips[0] as [LocalEntry, LocalEntry];
  const broken = { ...first, entry: { ...first.entry, sig: { ...first.entry.sig } }, contents: [{ sealed: {} }] } as LocalEntry;
  expect(checkTips(id, main, main, owner.identity)([...main, broken, second])).toMatchObject({ length: start, isWhole: false });
  expect(reach([first, second]).length).toBe(0);
});

it('a damaged project key opens nothing, and says so', async () => {
  const owner = await server.owner();
  const { id } = await owner.create('Keys', '', DEFAULT_COLUMNS);
  const [key] = (await owner.open(id)).past.keys();
  if (key === undefined) throw new Error('No key');
  expect(opens(id, key, owner.identity)).toBe(true);
  expect(opens('another-project', key, owner.identity)).toBe(false);
  expect(opens(id, { ...key, recipient: 'somebody' }, owner.identity)).toBe(false);
});
