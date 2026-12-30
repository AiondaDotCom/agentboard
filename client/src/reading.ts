import { parseChange, ticketIdOf, type BoardState, type BoardTicket, type Change, type FileRef, type Text } from '../../src/e2e/board.js';
import { entryHash, type Entry } from '../../src/e2e/entry.js';
import { RULES, type AccessState } from '../../src/e2e/access.js';
import { unwrapProjectKey, wrappedKeyHash, type WrappedKey } from '../../src/e2e/wrapped-key.js';
import { buildBoard, openEntry, type OpenedEntry, type Step } from '../../src/e2e/history.js';
import { keyId, type KeyPair } from '../../src/e2e/keys.js';
import type { StoredEntry } from '../../src/e2e/wire.js';
import type { Chain } from './chain.js';
import type { Identity } from './store.js';

/** One change of a history that does not count, decrypted. */
export interface ChangeView {
  readonly seq: number; readonly time: string; readonly author: string; readonly kind: string;
  readonly objectId: string; readonly ticketId: string | null; readonly texts: Readonly<Record<string, string>>; readonly values: Readonly<Record<string, unknown>>;
}

/** Two histories can have different keys for the same epoch. */
export type Keys = ReadonlyMap<number, readonly Uint8Array[]>;

export const NEWER = 'This project uses newer rules. Update agentboard-client';
/** Nobody here knows what the content means, so nothing of it is shown. Members, deletions and removals still count. */
export const isNewer = ({ rules, purged }: Pick<AccessState, 'rules' | 'purged'>): boolean => rules > RULES && !purged;

const TICKET_STATE = 'state.ticket';
const PROJECT_STATE = 'state.project';
const VALUES = new Set(['columns', 'column', 'priority', 'workType', 'group', 'assignee', 'dependsOn', 'draft', 'order', 'usedIds']);
const iso = (time: number): string => new Date(time).toISOString();

const pairsOf = (identity: Identity): Map<string, KeyPair> => new Map([identity.keys, ...identity.formerKeys ?? []].map((pair) => [keyId(pair.publicKeys), pair]));

/** What was wrapped for earlier keys stays signed, but the owner has checked those for the current ones since. */
export function currentFirst(keys: readonly WrappedKey[], identity: Identity): WrappedKey[] {
  const current = keyId(identity.keys.publicKeys);
  return [...keys.filter(({ recipient }) => recipient === current), ...keys.filter(({ recipient }) => recipient !== current)];
}

/** Damaged keys open nothing, and must not hide the rest. */
export function openKeys(projectId: string, keys: readonly WrappedKey[], identity: Identity): Keys {
  const pairs = pairsOf(identity);
  const opened = new Map<number, Uint8Array[]>();
  const hashes = new Set<string>();
  for (const wrapped of keys) {
    const pair = pairs.get(wrapped.recipient);
    const hash = wrappedKeyHash(wrapped);
    if (pair === undefined || hashes.has(hash)) continue;
    hashes.add(hash);
    try {
      opened.set(wrapped.epoch, [...opened.get(wrapped.epoch) ?? [], unwrapProjectKey(wrapped, projectId, wrapped.epoch, pair)]);
    } catch {
      // Another copy may have it undamaged
    }
  }
  return opened;
}

/** Only the keys the owner has signed in this history. */
export function keysOf(chain: Chain, keys: readonly WrappedKey[], identity: Identity): Keys {
  const { access, projectId } = chain;
  return openKeys(projectId, currentFirst(keys, identity).filter((key) => access.wrappedKeys.get(`${String(key.epoch)}/${key.recipient}`) === wrappedKeyHash(key)), identity);
}

export interface Fitting {
  /** By epoch, the one to read this history with. */
  readonly keys: ReadonlyMap<number, Uint8Array>;
  /** The owner has signed another key for these, but it opens nothing, and one that is known here does. */
  readonly replaced: ReadonlySet<number>;
  /** There is content, and no known key opens any of it. */
  readonly useless: ReadonlySet<number>;
  /** An owner has signed another key for this client before, which nobody has delivered, and part of the content does not open with the known one. */
  readonly doubtful: ReadonlySet<number>;
}

/**
 * The key that is signed now can be a wrong one: whoever had stolen earlier owner keys could sign that. Opening
 * something proves nothing alone, because a member or the thief can write an entry with a key of their own. So only
 * what an owner has signed in this history counts, and the first one: an epoch begins with its real key.
 */
export function fittingKeys(chain: Chain, blocksOf: (hash: string, entry: Entry) => readonly (Buffer | null)[], keys: readonly WrappedKey[], identity: Identity): Fitting {
  const signed = keysOf(chain, keys, identity);
  const order = new Map<string, number>();
  for (const { seq, admin } of chain.entries) {
    for (const [place, hash] of Object.entries(admin?.access?.keys ?? {})) if (!order.has(`${place}/${hash}`)) order.set(`${place}/${hash}`, seq);
  }
  const listed = keys.flatMap((key) => { const seq = order.get(`${String(key.epoch)}/${key.recipient}/${wrappedKeyHash(key)}`); return seq === undefined ? [] : [{ key, seq }]; });
  const known = openKeys(chain.projectId, listed.sort((a, b) => a.seq - b.seq).map(({ key }) => key), identity);
  const contents = new Map<number, StoredEntry[]>();
  chain.entries.forEach((entry, index) => {
    if (entry.blocks.length === 0) return;
    const blocks = blocksOf(chain.states[index]?.head.hash as string, entry);
    if ((blocks[0] ?? null) !== null) contents.set(entry.epoch, [...contents.get(entry.epoch) ?? [], { entry, blocks }]);
  });
  const found = new Map<number, Uint8Array>();
  const [replaced, useless, doubtful] = [new Set<number>(), new Set<number>(), new Set<number>()];
  const here = new Set(keys.map(wrappedKeyHash));
  const pairs = pairsOf(identity);
  for (const [epoch, all] of known) {
    const [own] = signed.get(epoch) ?? [];
    const there = contents.get(epoch) ?? [];
    const fits = (key: Uint8Array): boolean => there.some((stored) => { const { content } = openEntry(stored, key); return content !== 'gone' && 'changes' in content; });
    const fitting = there.length === 0 ? own : all.find(fits);
    if (fitting === undefined && there.length > 0) useless.add(epoch);
    // What was written down again since does not need them any more
    const isBroken = ({ entry, blocks }: StoredEntry): boolean => { const { content } = openEntry({ entry, blocks }, fitting); return entry.seq > chain.access.border && content !== 'gone' && 'broken' in content; };
    const [first] = [...order.keys()].map((place) => place.split('/') as [string, string, string]).filter(([number, recipient]) => Number(number) === epoch && pairs.has(recipient));
    if (fitting !== undefined && first !== undefined && !here.has(first[2]) && there.some(isBroken)) doubtful.add(epoch);
    if (fitting !== undefined && (own === undefined || !Buffer.from(own).equals(fitting))) replaced.add(epoch);
    const key = fitting ?? own;
    if (key !== undefined) found.set(epoch, key);
  }
  return { keys: found, replaced, useless, doubtful };
}

/** With whichever key fits. */
export function openAny(stored: StoredEntry, keys: Keys): OpenedEntry {
  let opened = openEntry(stored, undefined);
  for (const key of keys.get(stored.entry.epoch) ?? []) {
    opened = openEntry(stored, key);
    if (opened.content === 'gone' || 'changes' in opened.content) return opened;
  }
  return opened;
}

/** What an entry says, whether it counts or not. */
export function changesIn({ entry, content }: OpenedEntry): Change[] {
  if (content === 'gone' || !('changes' in content)) return [];
  return content.changes.flatMap((change) => {
    try {
      return [parseChange(change, entry.seq, entry.epoch)];
    } catch {
      return [];
    }
  });
}

/** The same with the written down state of a ticket after a loss, which belongs to that ticket as well. */
export const ticketOf = (change: Pick<Change, 'kind' | 'objectId' | 'parentId'>): string | null => (change.kind === TICKET_STATE ? change.objectId : ticketIdOf(change));

/** Every block with content of a ticket, next to the id of that ticket. */
export function blocksOfTickets({ content }: OpenedEntry): (readonly [block: string, ticket: string])[] {
  if (content === 'gone' || !('changes' in content)) return [];
  return content.changes.flatMap(({ head: { kind, objectId, parentId }, blocks }) => {
    const ticket = typeof kind === 'string' && typeof objectId === 'string' ? ticketOf({ kind, objectId, ...(typeof parentId === 'string' ? { parentId } : {}) }) : null;
    return ticket === null ? [] : blocks.map((block) => [block, ticket] as const);
  });
}

/** Whether this ticket was deleted for good: its id is used, and it is not there. */
export const isPurgedIn = ({ usedIds, tickets }: BoardState, id: string): boolean => usedIds.has(id) && !tickets.has(id);

function split(content: Readonly<Record<string, unknown>>): Pick<ChangeView, 'texts' | 'values'> {
  const all = Object.entries(content);
  return {
    texts: Object.fromEntries(all.filter((pair): pair is [string, string] => !VALUES.has(pair[0]) && typeof pair[1] === 'string')),
    values: Object.fromEntries(all.filter(([field]) => VALUES.has(field))),
  };
}

/** What the owner has decided in an entry, in the readable part. */
export function decisionsOf({ admin = {} }: Entry): string[] {
  const { access, owner, close, project, takeover } = admin;
  return [
    ...(access === undefined ? [] : ['members.update']), ...(owner === undefined ? [] : ['owner.change']), ...(close === undefined ? [] : ['restore.close']),
    ...(project === undefined ? [] : [`project.${project.step}`]), ...(takeover === undefined ? [] : [`takeover.${takeover.step}`]),
  ];
}

/** Everything a checked history says. `blocksOf` gets the hash of an entry. With newer rules, `board` is only for finding out what is deleted. */
export function readHistory(chain: Chain, blocksOf: (hash: string, entry: Entry) => readonly (Buffer | null)[], keys: readonly WrappedKey[], identity: Identity): { steps: Step[]; board: BoardState; changes: ChangeView[]; fitting: Fitting } {
  const fitting = fittingKeys(chain, blocksOf, keys, identity);
  const steps = chain.steps((entry, hash) => blocksOf(hash, entry), fitting.keys);
  const board = buildBoard(chain.projectId, identity.owner, steps);
  const { authors } = chain.access;
  const changes = steps.flatMap((step): ChangeView[] => {
    const { entry } = step;
    const about = { seq: entry.seq, time: iso(entry.time), author: authors.get(entry.author)?.name ?? '' };
    const decisions = decisionsOf(entry).map((kind) => ({ ...about, kind, objectId: entry.projectId, ticketId: null, texts: {}, values: {} }));
    if (isNewer(board) || board.refused.has(entry.seq)) return decisions;
    // The state after a loss says nothing new
    const said = changesIn(step).filter(({ kind }) => kind !== TICKET_STATE && kind !== PROJECT_STATE);
    return [...decisions, ...said.map((change) => ({ ...about, kind: change.kind, objectId: change.objectId, ticketId: ticketIdOf(change), ...split(change.content ?? {}) }))];
  });
  return { steps, board, changes, fitting };
}

/** Last known title of every ticket. */
export function titlesOf(changes: readonly ChangeView[], board?: BoardState): Map<string, string> {
  const said = changes.flatMap(({ kind, objectId, texts }) => (kind.startsWith('ticket.') && texts['title'] !== undefined ? [[objectId, texts['title']] as const] : []));
  const shown = (board === undefined || isNewer(board) ? [] : [...board.tickets.values()]).flatMap(({ id, texts }) => (typeof texts['title'] === 'string' ? [[id, texts['title']] as const] : []));
  return new Map([...said, ...shown]);
}

// ---- One by one, also without a checked history ----

/** One change with what could be read of it. */
export interface Read {
  /** Of the entry it was first written in. */
  readonly seq: number; readonly hash: string;
  readonly author: string; readonly time: string;
  readonly change: Change; readonly ticketId: string | null;
  readonly texts: Readonly<Record<string, string>>; readonly values: Readonly<Record<string, unknown>>;
  readonly unreadable: boolean;
}

const known = (texts: Readonly<Record<string, Text | undefined>>): Record<string, string> => Object.fromEntries(Object.entries(texts).filter((pair): pair is [string, string] => typeof pair[1] === 'string'));

/** The written down state of a ticket as the changes that lead to it. Whoever wrote each of them is only said by the owner. */
function unfold(ticket: BoardTicket, by: Pick<Read, 'seq' | 'hash' | 'author' | 'time'>): Read[] {
  const { id, texts, comments, drafts, diagrams, deleted } = ticket;
  interface Written { readonly author: string; readonly time: number; readonly seq?: number; readonly hash?: string }
  const read = (kind: string, { author, time, seq = by.seq, hash = by.hash }: Written, about: { objectId?: string; refers?: Change['refers']; file?: FileRef; texts?: Readonly<Record<string, Text | undefined>>; values?: Record<string, unknown> }): Read => ({
    seq, hash, author, time: iso(time), ticketId: id, texts: known(about.texts ?? {}), values: about.values ?? {}, unreadable: Object.values(about.texts ?? {}).includes(null),
    change: { kind, objectId: about.objectId ?? id, ...(about.objectId === undefined ? {} : { parentId: id }), ...(about.refers === undefined ? {} : { refers: about.refers }), ...(about.file === undefined ? {} : { file: about.file }) },
  });
  const { column, priority, workType, group, assignee, dependsOn } = ticket;
  return [
    read('ticket.create', { author: ticket.author, time: ticket.createdAt }, { texts, values: { column, priority, workType, group, assignee, dependsOn } }),
    ...comments.map((comment) => read('comment.create', comment, { objectId: comment.id, texts: { body: comment.body, origin: comment.origin ?? undefined } })),
    ...drafts.flatMap((draft) => draft.versions.flatMap((version) => {
      const refers = { seq: version.seq, hash: version.hash };
      const { review, approvedAt } = version;
      return [
        read('draft.save', version, { objectId: draft.id, texts: version.texts, file: version.file }),
        ...version.screenshots.map((shot) => read('draft.screenshot', shot, { objectId: shot.id, refers, file: shot.file, texts: { info: shot.info, origin: shot.origin ?? undefined }, values: { draft: draft.id } })),
        ...(review === null ? [] : [read('draft.review', review, { objectId: draft.id, refers, texts: { review: review.text } })]),
        ...(approvedAt === null ? [] : [read('draft.approve', { author: '', time: approvedAt }, { objectId: draft.id, refers })]),
      ];
    })),
    ...diagrams.flatMap((diagram) => [
      ...diagram.versions.map((version) => read('diagram.save', version, { objectId: diagram.id, texts: version.texts })),
      ...(diagram.deleted === null ? [] : [read('diagram.delete', diagram.deleted, { objectId: diagram.id, refers: { seq: diagram.deleted.seq, hash: diagram.deleted.hash } })]),
    ]),
    ...(deleted === null ? [] : [read('ticket.delete', deleted, {})]),
  ];
}

/** Every change of an entry nobody has to have checked. */
export function readEntry(stored: StoredEntry, keys: Keys): Read[] {
  const { entry } = stored;
  const by = { seq: entry.seq, hash: entryHash(entry), author: entry.author, time: iso(entry.time) };
  return changesIn(openAny(stored, keys)).flatMap((change): Read[] => {
    const { content } = change;
    if (change.kind === TICKET_STATE && content !== null && content !== undefined) {
      try {
        return unfold({ ...content, id: change.objectId } as unknown as BoardTicket, by);
      } catch {
        return [];
      }
    }
    if (change.kind === PROJECT_STATE) {
      const { texts = {}, columns } = (content ?? {}) as { texts?: Record<string, Text>; columns?: unknown };
      return [{ ...by, change: { ...change, kind: 'project.state' }, ticketId: null, texts: known(texts), values: { columns }, unreadable: content === null }];
    }
    return [{ ...by, change, ticketId: ticketOf(change), ...split(content ?? {}), unreadable: content === null }];
  });
}

/** The state after a loss repeats what was written before. Each comment, file and version counts once. */
export function withoutRepeated(all: readonly Read[]): Read[] {
  const places = new Map<string, number>();
  const kept: Read[] = [];
  for (const each of all) {
    const { change: { kind, objectId, refers }, hash, time } = each;
    const which = kind === 'comment.create' || kind === 'draft.screenshot' ? '' : refers === undefined ? hash : kind === 'draft.review' ? `${refers.hash}/${time}` : refers.hash;
    const name = `${kind}/${objectId}/${which}`;
    const place = kind.startsWith('ticket.') || kind.startsWith('project.') ? undefined : places.get(name);
    if (place === undefined) places.set(name, kept.push(each) - 1);
    // What is gone in one entry can still be in another
    else if (kept[place]?.unreadable === true && !each.unreadable) kept[place] = { ...each, seq: kept[place].seq, hash: kept[place].hash };
  }
  return kept;
}
