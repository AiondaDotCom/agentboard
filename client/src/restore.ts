import { createHash } from 'node:crypto';
import { BoardRuleError, type BoardState } from '../../src/e2e/board.js';
import { entryHash, isEntrySigned, type ChainEntry, type ChainHead, type DroppedClosing, type LostPart } from '../../src/e2e/chain.js';
import { E2eError, type Encodable } from '../../src/e2e/encoding.js';
import type { WrappedKey } from '../../src/e2e/envelope.js';
import { fingerprint, keyId, parsePublicKeys, sign, type PublicKeys } from '../../src/e2e/keys.js';
import type { Member } from '../../src/e2e/membership.js';
import { isOwnerChange } from '../../src/e2e/owner-change.js';
import { closingOf, purgedBy, purgedIn } from '../../src/e2e/restore.js';
import type { RestoreProject, RestoreStatus } from '../../src/services/restore.js';
import { memberOf } from './computer.js';
import { disputedOf, disputedViews, type DisputedView } from './disputed.js';
import { OwnCopy } from './own-copy.js';
import { checkTips, commonOf, opens, Past, readChanges, readHistory, type ChangeView } from './past.js';
import { onlyThere, type OnlyThere } from './only-there.js';
import { type Project, TamperError, type Workspace } from './project.js';
import { route } from './route.js';
import type { LocalEntry } from './store.js';

/** One complete, checked history. */
export interface HistoryView {
  /** Of its last entry. Names the history. */
  readonly hash: string;
  readonly seq: number;
  readonly closing: number;
  readonly current: boolean;
  /** The highest closing number counts, then the longest one. */
  readonly recommended: boolean;
  /** What it has after the last entry it shares with the current one. */
  readonly common: ChainHead;
  readonly from: string; readonly until: string;
  readonly changes: readonly ChangeView[];
  /** Deletions for good and closing entries in it that are signed with a former key of the owner only. It cannot go on without them, so each has to be confirmed. */
  readonly orders: readonly string[];
  readonly disputed: readonly DisputedView[];
  readonly takeover: string | null;
}
/** The last entry all histories have before the first disputed deletion, if none of them can go on without one. */
export interface BackView extends ChainHead { readonly until: string; readonly takeover: string | null }
/** The entry before one disputed decision, a deletion or closing entry, that all histories share. The last one, with `order: null`, is their last common entry. */
export interface StepView extends BackView { readonly order: string | null }
/** Entries of a history that cannot be put together from all copies. */
export interface GapView { readonly missingUntil: number; readonly known: readonly { readonly seq: number; readonly kinds: readonly string[] }[] }
export interface MissingView extends LostPart {
  readonly objectId: string; readonly ticketId: string | null; readonly title: string; readonly fields: readonly string[];
  /** Values that need a new one, with the last known one. */
  readonly needed: Readonly<Record<string, unknown>>;
}
/** Somebody deleted something for good in another history. */
export interface OrderView {
  readonly hash: string; readonly seq: number; readonly project: boolean;
  readonly tickets: readonly { readonly id: string; readonly title: string; readonly changedLater: boolean }[];
  /** Signed with the current key or before its transition, in a complete history. All others may be forged. */
  readonly certain: boolean;
}
export interface MemberChoice { readonly key: string; readonly id: string; readonly name: string; readonly fingerprint: string; readonly own: boolean }
export interface ProjectRestore {
  readonly id: string;
  readonly name: string;
  readonly open: boolean;
  readonly deleted: boolean; readonly purged: boolean;
  /** Why nothing can be decided here, or null. */
  readonly problem: string | null;
  /** The server does not show everything this computer has. Until it does, nothing can be decided. */
  readonly withheld: boolean;
  readonly head: ReviewedHead | null;
  /** Later changes may be missing. */
  readonly until: string | null;
  readonly closing: number;
  readonly takeover: string | null;
  /** Nothing in it can be checked. All the owner can do is to give it up, and with it the takeover of the project `source`. */
  readonly stuck: { readonly source: string | null; readonly sourceExists: boolean; readonly givenUp: boolean } | null;
  /** It still belongs to former keys of the owner. `close` changes that too, after the owner has confirmed it. */
  readonly formerOwner: boolean;
  readonly histories: readonly HistoryView[];
  readonly back: BackView | null;
  /** The owner decides about each disputed decision. It goes on from the step of the first one that is refused. */
  readonly steps: readonly StepView[];
  /** Another history had released the takeover, this one has not. What the new project has on its own would be hidden. */
  readonly onlyHere: OnlyThere | null;
  readonly gaps: readonly GapView[];
  readonly missing: readonly MissingView[];
  /** Epochs whose project key no copy has. Their texts are lost with it. */
  readonly missingEpochs: readonly number[];
  readonly orders: readonly OrderView[];
  /** Computers of the owner. An agent becomes a member when it is set up again. */
  readonly computers: readonly MemberChoice[];
  readonly agents: readonly { readonly id: string; readonly name: string; readonly ready: boolean }[];
}
export interface AgentRestore {
  readonly id: string; readonly name: string; readonly suspended: boolean; readonly paired: boolean;
  /** Projects in which its former key was a member. */
  readonly projects: readonly string[];
  /** Only the agent itself says so. */
  readonly claims: readonly string[];
  readonly checks: readonly string[];
  readonly blocked: string | null;
}
export interface RestoreView {
  readonly set: string; readonly projects: readonly ProjectRestore[]; readonly agents: readonly AgentRestore[];
  /** Old projects that were released to several encrypted ones. The owner chooses the one that counts. */
  readonly targets: readonly { readonly source: string; readonly name: string; readonly candidates: readonly string[] }[];
  /** What the last closing entries continue. A person compares this with `confirm-restore`. */
  readonly accepted: readonly { readonly id: string; readonly head: ChainHead }[];
  /** All this computer has comes from the server as it is now, so it cannot say what is missing there. */
  readonly withoutCopy: boolean;
}

export interface Decision {
  readonly head: ReviewedHead;
  /** Keys of the other computers the owner has compared. */
  readonly computers?: readonly string[] | undefined;
  readonly orders?: readonly string[] | undefined;
  /** By id of the ticket or project. */
  readonly values?: Readonly<Record<string, Readonly<Record<string, Encodable>>>> | undefined;
  readonly acceptLost?: boolean | undefined;
  readonly acceptGaps?: boolean | undefined;
  /** The `digest` of `onlyHere`: the owner has saved this content or gives it up. */
  readonly acceptOnlyHere?: string | undefined;
  /** The project is one of the owner, although it still belongs to former keys. */
  readonly confirmOwner?: boolean | undefined;
}

/**
 * What the owner has looked at. `review` also names what a signature gives up without
 * being part of the history: other histories, lost content and orders. The data set decides
 * which agents were set up again, and those become members with their new keys. A server could
 * show one thing to the person and another one before the signature.
 */
export type ReviewedHead = ChainHead & { readonly review: string };

interface Loaded {
  /** Without anything this computer has. */
  readonly missing: RestoreProject['missing'];
  readonly withheld: boolean;
  readonly main: readonly LocalEntry[];
  readonly state: BoardState;
  readonly histories: readonly { readonly tip: string; readonly entries: readonly LocalEntry[]; readonly state: BoardState; readonly changes: readonly ChangeView[] }[];
  /** Entries that belong to no complete history, by history. */
  readonly pieces: readonly (readonly LocalEntry[])[];
  readonly orders: readonly { readonly entry: ChainEntry; readonly certain: boolean }[];
  readonly back: ChainHead | null;
  readonly nameOf: (ticketId: string) => string;
  readonly title: string;
}

/** Agents whose number the owner has compared since the restore. Only their new keys become members. */
interface Restored { readonly set: string; readonly agents: readonly { readonly agentId: string; readonly projects: readonly string[] }[] }
const FILE = 'restored-agents.json';
const FIRST_LIST = 'The first member list of this project is missing or damaged in every copy so far. Without it nobody can check who was allowed to write, so the project stays locked. Set up more agents or computers that have a copy';
const OUTDATED = 'This project still belongs to earlier owner keys. Change it first under "Owner keys and computers"';

const DISPUTED = 'This history contains deletions for good, or a finished restore, signed with a former owner key. They may be forged. Confirm each of them, or continue with another history';
const WITHHELD = 'The server does not show everything this computer has, although it was handed over. Do not finish anything: it would be lost, or what you have deleted would be back. Look again later, and check the server if this stays';
const CHANGED = 'The project was changed since you looked at it. Look at it again';
const KEY_WITHHELD = 'The server holds back a project key and does not say so. Nothing was finished. Look at the project again, and check the server if this stays';

/** Somebody with a former owner key can delete for good without any backup, too, and a project key can be gone. */
const isListed = ({ open, aside, disputed, missing }: RestoreProject): boolean => open || aside > 0 || disputed || missing.epochs.length > 0;
const isDisputed = ({ histories }: ProjectRestore): boolean => histories.some(({ current, orders }) => current && orders.length > 0);
const headOf = (entries: readonly LocalEntry[], length = entries.length): ChainHead => {
  const last = entries[length - 1];
  return last === undefined ? { seq: 0, hash: '' } : { seq: last.entry.seq, hash: entryHash(last.entry) };
};
const timeAt = (entries: readonly LocalEntry[], length: number): string => new Date(entries[length - 1]?.entry.time ?? 0).toISOString();
const reviewed = ({ state, histories, pieces, missing, orders }: Loaded, set: string, agents: readonly Member[]): ReviewedHead => ({
  ...state.head, review: createHash('sha256').update(JSON.stringify([
    histories.map(({ tip }) => tip).sort(), pieces.map((piece) => piece.map(({ entry }) => entryHash(entry))).sort(), missing, orders.map(({ entry, certain }) => [entryHash(entry), certain]).sort(), set, agents.map(({ agentId, keys }) => [agentId, keyId(keys)]).sort(),
  ])).digest('hex'),
});
const chainOf = (entries: readonly LocalEntry[]): ChainEntry[] => entries.map(({ entry }) => entry);

/**
 * Leads the owner through a restore of the server: brings back what this computer
 * has, shows what others have delivered, and signs one closing entry per project.
 */
export class Restore {
  constructor(private readonly workspace: Workspace) {}

  private get api(): Workspace['api'] { return this.workspace.api; }
  status(): Promise<RestoreStatus> { return this.api.call<RestoreStatus>('GET', '/restore'); }

  // ---- Looking ----

  async view(): Promise<RestoreView> {
    const { store } = this.workspace;
    const isLoaded = (project: RestoreProject): boolean => isListed(project) || (project.closing > 0 && this.workspace.identity.former !== undefined) || this.isDisputedHere(project.id);
    let status = await this.status();
    const withoutCopy = this.workspace.isNewSince(status.set);
    const left = new Set(store.projectIds());
    for (;;) {
      // Created after the backup: the server does not know them at all
      const due = [...left].filter((id) => status.projects.every((project) => project.id !== id || isLoaded(project)));
      if (due.length === 0) break;
      for (const id of due) { await this.deliver(id); left.delete(id); }
      status = await this.status();
    }
    const projects: ProjectRestore[] = [];
    await this.lookForRemoved(status.set);
    const former = new Map<string, string[]>();
    for (const each of status.projects.filter(isLoaded)) {
      const { view, agents } = await this.project(each, status);
      if (!isListed(each) && !isDisputed(view)) continue;
      projects.push(view);
      for (const id of agents) former.set(id, [...former.get(id) ?? [], each.id]);
    }
    const accepted = store.projectIds().flatMap((id) => {
      const last = store.entries(id).filter(({ entry }) => closingOf(entry) !== undefined).at(-1)?.entry;
      return last === undefined ? [] : [{ id, head: { seq: last.seq - 1, hash: last.prev } }];
    });
    const targets = (await this.sources()).flatMap(({ id, name, takenOver }) => (takenOver?.candidates === undefined ? [] : [{ source: id, name, candidates: takenOver.candidates }]));
    return { set: status.set, projects, agents: await this.agents(status, former), targets, accepted, withoutCopy };
  }

  /** The server only names deletions. A restore may have been ended with a former key as well. */
  isDisputedHere(id: string): boolean {
    const { identity } = this.workspace;
    return (identity.former ?? []).length > 0 && disputedOf(this.workspace.entriesOf(id), identity.owner).length > 0;
  }

  private async deliver(id: string): Promise<void> {
    const { store, identity } = this.workspace;
    // Not opened: even a damaged copy can have what the server misses
    await new Past(id, this.api, store, identity).deliver();
  }

  private async agents(status: RestoreStatus, former: ReadonlyMap<string, readonly string[]>): Promise<AgentRestore[]> {
    const known = await this.api.call<{ id: string; name: string; paired: boolean; suspended?: true; blocked?: { keys: unknown } }[]>('GET', '/agents');
    const all = [...known, ...forgottenAgents(this.workspace, known).map((agent) => ({ ...agent, paired: false, suspended: true as const, blocked: undefined }))];
    return all.map(({ id, name, paired, suspended, blocked }) => ({
      id, name, paired, suspended: suspended === true, blocked: blocked === undefined ? null : fingerprint(parsePublicKeys(blocked.keys)),
      projects: former.get(id) ?? [], claims: status.claims.filter(({ agentId }) => agentId === id).map((claim) => claim.id),
      checks: status.projects.filter(({ checkers }) => checkers.includes(id)).map((project) => project.id),
    }));
  }

  private async project(status: RestoreProject, all: RestoreStatus): Promise<{ view: ProjectRestore; agents: string[] }> {
    const empty = {
      id: status.id, open: status.open, name: status.id, deleted: false, purged: false, withheld: false, head: status.head === null ? null : { ...status.head, review: '' }, until: null, closing: status.closing, takeover: null, stuck: null, formerOwner: false, back: null, steps: [], onlyHere: null,
      histories: [], gaps: [], missing: [], missingEpochs: status.missing.epochs, orders: [], computers: [], agents: [],
    };
    if (status.head === null) {
      const stuck = await this.stuck(status.id);
      const withheld = !stuck.givenUp && await this.isWithheld(status.id);
      return { view: { ...empty, problem: withheld ? WITHHELD : FIRST_LIST, withheld, stuck: withheld ? null : stuck }, agents: [] };
    }
    let loaded: Loaded;
    try {
      loaded = await this.load(status);
    } catch (error) {
      if (!(error instanceof E2eError || error instanceof BoardRuleError || error instanceof TamperError)) throw error;
      return { view: { ...empty, problem: error.message }, agents: [] };
    }
    const { main, state, histories, pieces, nameOf, missing, withheld } = loaded;
    const best = histories.reduce((a, b) => { const [x, y] = [a, b].map((each) => each.state.closing?.number ?? 0) as [number, number]; return y > x || (y === x && b.entries.length > a.entries.length) ? b : a; });
    const listed = this.lastList(main).filter(({ computer }) => computer !== true);
    const ready = this.agentsOf(status.id, state, all.set);
    const others = ready.filter(({ agentId }) => !listed.some((agent) => agent.agentId === agentId));
    const { computer } = this.workspace.identity;
    const later = (id: string, seq: number): boolean => state.tickets.get(id)?.deleted === null && loaded.main.some(({ entry }) => entry.seq > seq && entry.changes.some(({ objectId, parentId }) => objectId === id || parentId === id));
    const takeoverAt = (seq: number): string | null => readHistory(status.id, main.slice(0, seq), [], this.workspace.identity).state.takeover?.status ?? null;
    const view: ProjectRestore = {
      ...empty, head: reviewed(loaded, all.set, ready), name: loaded.title, deleted: state.deleted !== null, purged: state.purged, until: timeAt(main, main.length), takeover: state.takeover?.status ?? null,
      problem: withheld ? WITHHELD : this.isOutdated(state) ? OUTDATED : null, withheld, missingEpochs: missing.epochs, formerOwner: this.isOutdated(state),
      back: loaded.back === null ? null : { ...loaded.back, until: timeAt(main, loaded.back.seq), takeover: takeoverAt(loaded.back.seq) },
      onlyHere: await this.onlyHere(status.id, loaded),
      steps: this.steps(loaded).map((step) => ({ ...step, until: timeAt(main, step.seq), takeover: takeoverAt(step.seq) })),
      histories: histories.map((each) => {
        const common = commonOf(chainOf(each.entries), chainOf(main));
        return {
          hash: each.tip, seq: each.entries.length, closing: each.state.closing?.number ?? 0, current: each.tip === state.head.hash, recommended: each === best, common: headOf(each.entries, common),
          from: timeAt(each.entries, Math.min(common + 1, each.entries.length)), until: timeAt(each.entries, each.entries.length), changes: each.changes.filter(({ seq }) => seq > common),
          orders: this.disputed(each).map(entryHash), disputed: disputedViews(chainOf(each.entries), this.workspace.identity.owner, nameOf), takeover: each.state.takeover?.status ?? null,
        };
      }),
      gaps: pieces.map((piece) => ({ missingUntil: (piece[0] as LocalEntry).entry.seq - 1, known: piece.map(({ entry }) => ({ seq: entry.seq, kinds: entry.changes.map(({ kind }) => kind) })) })),
      missing: [
        ...missing.contents.map((part) => ({ seq: part.seq, index: part.index, objectId: part.objectId, ticketId: part.ticketId, title: part.ticketId === null ? '' : nameOf(part.ticketId), fields: part.fields, needed: this.lastKnown(state, part) })),
        ...missing.files.map(({ hash, ticketId }) => ({ ...placeOf(main, hash), file: hash, objectId: ticketId, ticketId, title: nameOf(ticketId), fields: ['file'], needed: {} })),
      ],
      orders: loaded.orders.map(({ entry, certain }) => {
        const { tickets, project } = purgedBy(entry);
        const split = Math.max(0, ...histories.filter(({ entries }) => entries.some((other) => other.entry === entry)).map(({ entries }) => commonOf(chainOf(entries), chainOf(main))));
        return { hash: entryHash(entry), seq: entry.seq, project, certain, tickets: [...tickets].map((id) => ({ id, title: nameOf(id), changedLater: later(id, split) })) };
      }),
      computers: (state.list?.members ?? []).filter((member) => member.computer === true).map(({ keys, agentId, name }) => ({
        key: keyId(keys), id: agentId, name, fingerprint: fingerprint(keys), own: computer !== undefined && keyId(computer.keys.publicKeys) === keyId(keys),
      })),
      // Also who becomes a member without having been one
      agents: [...listed, ...others].map(({ agentId, name }) => ({ id: agentId, name, ready: ready.some((agent) => agent.agentId === agentId) })),
    };
    return { view, agents: listed.map(({ agentId }) => agentId) };
  }

  /** Members before the restore: a closing entry without them does not make anybody forget who they were. */
  private lastList(main: readonly LocalEntry[]): readonly Member[] {
    const lists = main.filter(({ entry }) => closingOf(entry) === undefined).flatMap(({ contents }) => contents.flatMap((content) => content?.list ?? []));
    return lists.at(-1)?.members ?? [];
  }

  private lastKnown(state: BoardState, { ticketId, needed }: RestoreProject['missing']['contents'][number]): Record<string, unknown> {
    const ticket = ticketId === null ? undefined : state.tickets.get(ticketId);
    if (ticket?.deleted !== null && ticketId !== null) return {};
    const known: Record<string, unknown> = ticket === undefined ? { columns: state.columns } : { ...ticket, column: state.columns.includes(ticket.column) ? ticket.column : state.columns[0] };
    return Object.fromEntries(needed.map((field) => [field, known[field] ?? null]));
  }

  /** What the server keeps aside, and everything of a project it cannot check. */
  private async asideOf(id: string): Promise<{ entries: LocalEntry[]; keys: WrappedKey[] }> {
    const [entries, keys]: [LocalEntry[], WrappedKey[]] = [[], []];
    for (let from: number | null = 0; from !== null;) {
      const answer: { entries: LocalEntry[]; keys: WrappedKey[]; next: number | null } = await this.api.call('GET', route`/restore/projects/${id}/aside?from=${from}`);
      entries.push(...answer.entries);
      keys.push(...answer.keys);
      from = answer.next;
    }
    return { entries, keys };
  }

  private async isWithheld(id: string): Promise<boolean> {
    const own = new OwnCopy(this.workspace, id);
    return own.isWithheld((await this.asideOf(id)).entries);
  }

  /** Everything the server has of a project, put together by hash and checked. */
  private async load(status: RestoreProject): Promise<Loaded> {
    const { api, workspace: { identity } } = this;
    const { id } = status;
    // Before the server is asked: whatever is in it then has already arrived there
    const own = new OwnCopy(this.workspace, id);
    const main: LocalEntry[] = [];
    const keys: WrappedKey[] = [];
    for (;;) {
      const answer = await api.call<{ entries: LocalEntry[]; keys: WrappedKey[] }>('GET', route`/projects/${id}/entries?after=${main.length}`);
      main.push(...answer.entries);
      if (main.length === answer.entries.length) keys.push(...answer.keys);
      if (answer.entries.length === 0) break;
    }
    const given = await this.asideOf(id);
    keys.push(...given.keys, ...own.keys);
    const first = readHistory(id, main, keys, identity);
    const { others, missing, withheld } = own.combine(main, first.state, given.entries, status.missing);
    const known = new Map([...others, ...main].map((local) => [entryHash(local.entry), local]));
    const parents = new Set([...known.values()].map(({ entry }) => entry.prev));
    const mainTip = headOf(main).hash;
    const checked = checkTips(id, [...known.values()], main, identity);
    const usable = keys.filter((key) => opens(id, key, identity));
    const histories: { tip: string; entries: LocalEntry[]; state: BoardState; changes: ChangeView[] }[] = [{ tip: mainTip, entries: main, ...first }];
    const pieces: LocalEntry[][] = [];
    for (const tip of [...known.keys()].filter((hash) => hash !== mainTip && !parents.has(hash))) {
      const entries: LocalEntry[] = [];
      for (let next = known.get(tip); next !== undefined; next = known.get(next.entry.prev)) entries.unshift(next);
      // As far as it can be checked. A list that is gone everywhere ends it
      const { state: reached, length } = checked(entries);
      const common = commonOf(chainOf(entries), chainOf(main));
      if (length > common) {
        const changes = [...first.changes.filter(({ seq }) => seq <= common), ...readChanges(id, entries.slice(common, length), reached, usable, identity)];
        histories.push({ tip: headOf(entries, length).hash, entries: entries.slice(0, length), state: reached, changes });
      }
      const rest = entries.slice(Math.max(length, common));
      if (rest.length > 0 && rest.some(({ entry }) => this.isFromOwner(entry) || identityKnows(main, entry))) pieces.push(rest);
    }
    const { state } = histories[0] as (typeof histories)[number];
    const gone = purgedIn(this.isOutdated(state) ? [] : chainOf(main));
    const orders = new Map<string, Loaded['orders'][number]>();
    const add = (entry: ChainEntry, certain: boolean): void => {
      const { tickets, project } = purgedBy(entry);
      if (known.get(entryHash(entry)) === main[entry.seq - 1] || !this.isFromOwner(entry) || (!project && ![...tickets].some((each) => !gone.tickets.has(each))) || gone.project) return;
      orders.set(entryHash(entry), { entry, certain: certain || orders.get(entryHash(entry))?.certain === true });
    };
    // A former key counts only up to the transition, and the end of such a history shows the current one
    for (const each of histories.slice(1)) for (const { entry } of each.entries) add(entry, keyId(each.state.owner) === keyId(identity.owner));
    for (const { entry } of pieces.flat()) add(entry, false);
    for (const entry of this.disputed({ entries: main, state }).filter((each) => { const { tickets, project } = purgedBy(each); return project || tickets.size > 0; })) orders.set(entryHash(entry), { entry, certain: false });
    const isBlocked = histories.every((each) => this.disputed(each).length > 0);
    const shared = Math.min(...histories.map(({ entries }) => commonOf(chainOf(entries), chainOf(main))), ...isBlocked ? this.disputed({ entries: main, state }).map(({ seq }) => seq - 1) : []);
    const titles = new Map(histories.flatMap(({ changes }) => changes).flatMap(({ kind, objectId, texts }) => (kind.startsWith('ticket.') && texts['title'] !== undefined ? [[objectId, texts['title']] as const] : [])));
    const name = (histories[0]?.changes ?? []).filter(({ kind, texts }) => kind.startsWith('project.') && texts['name'] !== undefined).at(-1)?.texts['name'];
    return { missing, withheld, main, state, histories, pieces, orders: [...orders.values()], back: isBlocked && shared > 0 ? headOf(main, shared) : null, nameOf: (ticketId) => titles.get(ticketId) ?? ticketId, title: name ?? id };
  }

  private isOutdated({ owner }: BoardState): boolean { return keyId(owner) !== keyId(this.workspace.identity.owner); }

  private disputed({ entries }: { readonly entries: readonly LocalEntry[]; readonly state: BoardState }): ChainEntry[] { return disputedOf(chainOf(entries), this.workspace.identity.owner); }

  private steps({ main, state, histories }: Loaded): (ChainHead & { order: string | null })[] {
    const common = Math.min(...histories.map(({ entries }) => commonOf(chainOf(entries), chainOf(main))));
    const isBlocked = histories.every((each) => this.disputed(each).some(({ seq }) => seq > common));
    return [
      ...this.disputed({ entries: main, state }).filter(({ seq }) => seq <= common).map((entry) => ({ ...headOf(main, entry.seq - 1), order: entryHash(entry) })),
      ...(isBlocked && histories.length > 1 && common > 0 ? [{ ...headOf(main, common), order: null }] : []),
    ];
  }

  private isFromOwner(entry: ChainEntry): boolean {
    const { owner, former = [] } = this.workspace.identity;
    return [owner, ...former].some((keys) => isEntrySigned(entry, keys));
  }

  /** The entry itself is signed by the owner, even if nobody can check what came after it. */
  private async stuck(id: string): Promise<NonNullable<ProjectRestore['stuck']>> {
    const { entries: [given] } = await this.api.call<{ entries: LocalEntry[] }>('GET', route`/restore/projects/${id}/chain?after=0`);
    // Signed as well, but the start of another project says nothing about this one
    const first = given?.entry.projectId === id && given.entry.seq === 1 ? given : undefined;
    const source = first === undefined || !this.isFromOwner(first.entry) ? undefined : first.entry.changes.find(({ kind }) => kind === 'takeover.start')?.parentId;
    const { directory } = this.workspace;
    await directory.load();
    return { source: source ?? null, sourceExists: (await this.sources()).some((project) => project.id === source), givenUp: directory.isGivenUp(id) };
  }

  private sources(): Promise<{ id: string; name: string; takenOver?: { candidates?: string[] } }[]> { return this.api.call('GET', '/takeovers'); }

  // ---- Deciding ----

  /** Only for a project that is stuck. Nothing waits for it any more, and the old project of its takeover can be changed again. Final. `source` is that old project, as it was shown. */
  async giveUp(id: string, source: string | null): Promise<void> {
    const stuck = (await this.status()).projects.some((project) => project.id === id && project.head === null) ? await this.stuck(id) : null;
    if (stuck === null) throw new BoardRuleError('invalid', 'Only a project that cannot be checked can be given up');
    if (stuck.source !== source) throw new BoardRuleError('changed', CHANGED);
    if (await this.isWithheld(id)) throw new BoardRuleError('invalid', WITHHELD);
    await this.workspace.directory.sign({}, {}, { [id]: stuck.source === null ? { as: 'uncheckable', of: null } : { as: 'givenUp', of: stuck.source } });
  }

  /** The other projects stay as projects of their own. */
  async chooseTarget(source: string, target: string): Promise<void> {
    await this.workspace.directory.sign({}, {}, { [source]: { as: 'target', of: target } });
  }

  /** Another history goes on, or the last entry before the first disputed decision the owner refuses, that is not in `confirmed`. It only counts for the clients with the closing entry. */
  async choose(id: string, hash: string, confirmed: readonly string[] = []): Promise<void> {
    const found = (await this.status()).projects.find((project) => project.id === id);
    if (found === undefined) throw new BoardRuleError('not_found', 'Project not found');
    const loaded = await this.load(found);
    const { histories, withheld } = loaded;
    if (withheld) throw new BoardRuleError('invalid', WITHHELD);
    const isRefused = (each: Loaded['histories'][number]): boolean => !this.disputed(each).every((entry) => confirmed.includes(entryHash(entry)));
    const start = histories.every(isRefused) ? this.steps(loaded).find(({ order }) => order === null || !confirmed.includes(order)) : undefined;
    const history = histories.find(({ tip }) => tip === hash);
    if (history === undefined && start?.hash !== hash) throw new BoardRuleError('changed', 'This history is not there any more. Look at the project again');
    if (history !== undefined && isRefused(history)) throw new BoardRuleError('invalid', DISPUTED);
    await this.api.call('PUT', route`/restore/projects/${id}/choice`, { hash });
  }

  /**
   * Changing the owner of a project confirms the deletions and closing entries in it,
   * so the owner has looked at each of them first, also without a restore. `head` is
   * the end of the history that is changed then. Project keys that are gone are
   * decided first as well.
   */
  async requireUndisputed(id: string, confirmed: readonly string[] = [], head?: ChainHead): Promise<void> {
    const found = (await this.status()).projects.find((project) => project.id === id && project.head !== null);
    // Also if the server says nothing about it
    const loaded = found === undefined ? undefined : await this.load(found);
    const entries = loaded?.main ?? this.workspace.store.entries(id);
    if (head !== undefined && headOf(entries).hash !== head.hash) throw new BoardRuleError('changed', 'The project was changed since you looked at it. Compare its members again');
    if (!disputedOf(chainOf(entries), this.workspace.identity.owner).every((entry) => confirmed.includes(entryHash(entry)))) throw new BoardRuleError('invalid', `${DISPUTED}. Both are on the page about the restored backup`);
    if (loaded !== undefined && this.isOutdated(loaded.state) && loaded.missing.epochs.length > 0) throw new BoardRuleError('invalid', 'A project key is missing. Wait for more computers, or confirm on the page about the restored backup that it is lost');
  }

  /** Signs what the owner has decided about one project. */
  async close(id: string, { head, computers = [], orders: chosen = [], values = {}, acceptLost = false, acceptGaps = false, acceptOnlyHere, confirmOwner = false }: Decision): Promise<Project> {
    const status = await this.status();
    const found = status.projects.find((project) => project.id === id);
    if (found === undefined) throw new BoardRuleError('not_found', 'Project not found');
    const loaded = await this.load(found);
    const { state, main, histories, pieces, orders, missing, withheld } = loaded;
    if (withheld) throw new BoardRuleError('invalid', WITHHELD);
    const isFormer = this.isOutdated(state);
    if (isFormer && !confirmOwner) throw new BoardRuleError('forbidden', OUTDATED);
    const own = this.disputed({ entries: main, state }).map(entryHash);
    if (!own.every((hash) => chosen.includes(hash))) throw new BoardRuleError('invalid', DISPUTED);
    await this.lookForRemoved(status.set);
    const agents = this.agentsOf(id, state, status.set);
    if (state.head.hash !== head.hash || reviewed(loaded, status.set, agents).review !== head.review) throw new BoardRuleError('changed', CHANGED);
    if (pieces.length > 0 && !acceptGaps) throw new BoardRuleError('invalid', 'Entries of another history are missing. Wait for more computers, or confirm that they are lost');
    const onlyHere = await this.onlyHere(id, loaded);
    if (onlyHere !== null && onlyHere.digest !== acceptOnlyHere) throw new BoardRuleError('invalid', 'This history has no release of the takeover, so what only the new project has would be hidden. Save it in another project first, or confirm that you give it up');
    const purges = orders.filter(({ entry }) => chosen.includes(entryHash(entry)) && !own.includes(entryHash(entry))).map(({ entry }) => entry);
    if (orders.some(({ entry, certain }) => certain && !purges.includes(entry))) throw new BoardRuleError('invalid', 'What was deleted for good stays deleted. Look at the project again');
    const { tickets: gone, project: isGone } = purgedIn(purges);
    const open = (ticketId: string | null): boolean => !isGone && !gone.has(ticketId ?? '');
    const lost: LostPart[] = [
      ...missing.contents.filter(({ ticketId }) => open(ticketId)).map(({ seq, index }) => ({ seq, index })),
      ...missing.files.filter(({ ticketId }) => open(ticketId)).map(({ hash }) => ({ ...placeOf(main, hash), file: hash })),
    ];
    const epochs = state.purged || isGone ? [] : missing.epochs;
    if (lost.length + epochs.length > 0 && !acceptLost) throw new BoardRuleError('invalid', 'Content is missing. Wait for more computers, or confirm that it is lost');
    const dropped = this.droppedClosings(main, histories.slice(1).map(({ entries }) => entries), pieces);
    const number = Math.max(0, state.closing?.number ?? 0, ...dropped.map((other) => other.number)) + 1;
    const wanted = new Map(Object.entries(values).filter(([objectId]) => open(objectId)));
    const members = state.purged ? [] : this.membersOf(state, agents, computers);
    await this.workspace.readAgain(id, async (project) => {
      // Another answer of the server than the one before
      if (project.state.head.hash !== head.hash) throw new BoardRuleError('changed', CHANGED);
      // Named as missing or given: otherwise every other client would find out only after the signature
      if (!state.purged && !isGone && project.unopened().some((epoch) => !epochs.includes(epoch))) throw new BoardRuleError('invalid', KEY_WITHHELD);
      // The change to the new keys comes first and names the lost ones already
      if (isFormer) await project.changeOwner(new Set(computers), head, isGone ? missing.epochs : epochs);
      // Nothing but this change may have come in between
      const last = project.entries.at(-1) as ChainEntry;
      if (isFormer && !(isOwnerChange(last) && last.prev === head.hash)) throw new BoardRuleError('changed', CHANGED);
      await project.close({ number, set: status.set, lost, dropped, purges, ...(epochs.length === 0 || isFormer ? {} : { epochs }) }, members, wanted, isFormer ? project.state.head : head);
    }, true);
    return this.workspace.open(id);
  }

  private async onlyHere(id: string, { state: { takeover, purged }, histories }: Loaded): Promise<OnlyThere | null> {
    if (purged || takeover?.status === 'released' || !histories.some(({ state }) => state.takeover?.status === 'released')) return null;
    const source = takeover?.source ?? histories.flatMap(({ state }) => state.takeover?.source ?? [])[0] as string;
    const found = await onlyThere(this.workspace, id, source);
    return found.tickets.length === 0 ? null : found;
  }

  /** Every closing entry that is known and not part of the chosen history, or its clients would not follow. */
  private droppedClosings(main: readonly LocalEntry[], complete: readonly (readonly LocalEntry[])[], pieces: readonly (readonly LocalEntry[])[]): DroppedClosing[] {
    const dropped = new Map<string, DroppedClosing>();
    const add = (entry: ChainEntry, common: ChainHead): void => {
      const closing = closingOf(entry);
      if (closing !== undefined && !dropped.has(entryHash(entry)) && this.isFromOwner(entry)) dropped.set(entryHash(entry), { number: closing.number, hash: entryHash(entry), common });
    };
    const commons = complete.map((entries) => commonOf(chainOf(entries), chainOf(main)));
    complete.forEach((entries, index) => { for (const { entry } of entries.slice(commons[index])) add(entry, headOf(main, commons[index])); });
    for (const piece of pieces) {
      // Where it split off can only be guessed: nobody has the entries in between
      const before = (piece[0] as LocalEntry).entry;
      const split = before.prev === headOf(main, before.seq - 1).hash ? before.seq - 1 : Math.max(0, ...commons.filter((common) => common < before.seq)) || Math.min(main.length, before.seq - 1);
      for (const { entry } of piece) add(entry, headOf(main, split));
    }
    return [...dropped.values()];
  }

  /** This computer, the ones the owner has compared, and agents that were set up again. */
  private membersOf(state: BoardState, agents: readonly Member[], computers: readonly string[]): Member[] {
    const { computer } = this.workspace.identity;
    const own = computer === undefined ? [] : [memberOf(computer)];
    const isOwn = (keys: PublicKeys): boolean => own.some((member) => keyId(member.keys) === keyId(keys));
    return [
      ...(state.list?.members ?? []).filter((member) => member.computer === true && computers.includes(keyId(member.keys)) && !isOwn(member.keys)),
      ...agents, ...own,
    ];
  }

  /** Agents that were set up again and become members of this project. */
  private agentsOf(id: string, state: BoardState, set: string): Member[] {
    const ready = this.approved(set).filter(({ projects }) => projects.includes(id)).map(({ agentId }) => agentId);
    return this.workspace.preparedAgents(state).filter(({ agentId }) => ready.includes(agentId));
  }

  /** Another computer may have removed one of them since. Only the projects say so. */
  private async lookForRemoved(set: string): Promise<void> {
    if (this.approved(set).length > 0) for (const id of this.workspace.store.projectIds()) await this.workspace.open(id).catch(() => undefined);
  }

  // ---- Agents ----

  private approved(set: string): Restored['agents'] {
    const stored = this.workspace.store.read(FILE) as Restored | undefined;
    return stored?.set === set ? stored.agents : [];
  }

  /**
   * After the pairing number was compared: the agent may deliver what it has.
   * It becomes a member with the closing entry, or at once where that is there already.
   */
  async grant(agentId: string, projects: readonly string[]): Promise<void> {
    const { set } = await this.status();
    this.workspace.store.write(FILE, { set, agents: [...this.approved(set).filter((agent) => agent.agentId !== agentId), { agentId, projects }] } satisfies Restored);
    await this.api.call('PUT', route`/restore/checks/${agentId}`, { projects });
  }

  /** The owner has restored the computer of this agent and compared the fingerprint again. */
  async unblock(agentId: string, compared: string): Promise<void> {
    const all = await this.api.call<{ id: string; blocked?: { keys: unknown; blockedAt: string } }[]>('GET', '/agents');
    const blocked = all.find(({ id }) => id === agentId)?.blocked;
    if (blocked === undefined) throw new BoardRuleError('not_found', 'This agent is not blocked');
    const keys = parsePublicKeys(blocked.keys);
    if (compared.replace(/\s/g, '').toLowerCase() !== fingerprint(keys).replace(/\s/g, '').toLowerCase()) throw new BoardRuleError('invalid', 'This is not the fingerprint of the blocked agent. Nothing was changed');
    const { secretKeys } = this.workspace.identity.keys;
    await this.api.call('POST', route`/agents/${agentId}/unblock`, { signature: sign('agent-unblock', { agentId, agent: keyId(keys), blockedAt: blocked.blockedAt }, secretKeys) });
  }
}

/**
 * Agents the owner has set up after the backup was made. The server does not know them
 * any more, but the signed lists name them. A closing entry leaves out who is not back
 * yet, every other list without a former member has removed it on purpose.
 */
export function forgottenAgents({ store }: Workspace, known: readonly { readonly id: string }[]): { id: string; name: string }[] {
  const found = new Map<string, string>();
  for (const id of store.projectIds()) {
    let before: readonly Member[] = [];
    for (const { entry, contents } of store.entries(id)) {
      const list = contents.flatMap((content) => content?.list ?? []).at(-1);
      if (list === undefined) continue;
      if (closingOf(entry) === undefined) for (const { agentId } of before) found.delete(agentId);
      for (const { agentId, name, computer } of list.members) if (computer !== true) found.set(agentId, name);
      before = list.members;
    }
  }
  for (const { id } of known) found.delete(id);
  return [...found].map(([id, name]) => ({ id, name }));
}

/** Projects that wait for the owner after a restore, also those the server does not know any more, whatever else is open. */
export async function waitingProjects(workspace: Workspace): Promise<Set<string>> {
  const { projects } = await new Restore(workspace).status();
  const open = projects.filter((project) => project.open && !(project.head === null && workspace.directory.isGivenUp(project.id))).map(({ id }) => id);
  const listed = new Set(projects.map(({ id }) => id));
  return new Set([...open, ...workspace.store.projectIds().filter((id) => !listed.has(id) && !workspace.directory.isGivenUp(id))]);
}

/** The entry that names a file. */
function placeOf(main: readonly LocalEntry[], hash: string): { seq: number; index: number } {
  const found = main.flatMap(({ entry }) => entry.changes.map((change, index) => ({ seq: entry.seq, index, isIt: Object.values(change.sealed ?? {}).includes(hash) }))).find(({ isIt }) => isIt);
  return { seq: found?.seq ?? 0, index: found?.index ?? 0 };
}

/** Garbage that nobody of this project has signed must not stop the owner. */
function identityKnows(main: readonly LocalEntry[], entry: ChainEntry): boolean {
  return main.some(({ contents }) => contents.some((content) => content?.list?.members.some(({ keys }) => isEntrySigned(entry, keys)) === true));
}
