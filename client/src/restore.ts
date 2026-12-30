import { createHash } from 'node:crypto';
import { BoardRuleError, type BoardState } from '../../src/e2e/board.js';
import { E2eError } from '../../src/e2e/encoding.js';
import { entryHash, isEntrySigned, type ChainHead, type DroppedClosing, type Entry, type Member } from '../../src/e2e/entry.js';
import { fingerprint, keyId, parsePublicKeys, sign, type PublicKeys } from '../../src/e2e/keys.js';
import { RULES } from '../../src/e2e/access.js';
import { buildBoard, type Step } from '../../src/e2e/history.js';
import type { StoredEntry } from '../../src/e2e/wire.js';
import type { RestoreProject, RestoreStatus } from '../../src/services/restore.js';
import { Chain } from './chain.js';
import { memberOf } from './computer.js';
import { disputedOf, disputedViews, isRemoving, type DisputedView } from './disputed.js';
import { OwnCopy } from './own-copy.js';
import { checkTips, commonOf, Past, serverAside, serverEntries } from './past.js';
import { onlyThere, type OnlyThere } from './only-there.js';
import { ownerOf, type Project, type Seen, TamperError, type Workspace } from './project.js';
import { blocksOfTickets, changesIn, decisionsOf, isNewer, isPurgedIn, NEWER, openAny, openKeys, readHistory, ticketOf, titlesOf, type ChangeView, type Fitting } from './reading.js';
import { recovering } from './repaired.js';
import { route } from './route.js';

/** One complete, checked history. */
export interface HistoryView {
  /** Of its last entry. Names the history. */
  readonly hash: string;
  readonly seq: number;
  readonly closing: number;
  /** With rules this version does not know. Then `changes` has only what is not encrypted. */
  readonly newer: boolean;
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
export interface MissingView {
  readonly seq: number; readonly time: string;
  /** What the missing blocks belong to. Null if nobody can tell any more, because the start of the entry is gone too. */
  readonly kind: string | null; readonly ticketId: string | null; readonly title: string;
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
  /** Gone on the server, but this computer has the key. Finishing the project puts it back. */
  readonly heldEpochs: readonly number[];
  /** The key that is here opens only a part, and the server does not show the one that was signed before it. */
  readonly doubtfulEpochs: readonly number[];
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

/** The data set, and the end of the history on the server, or empty: what the owner had in front of them. */
export interface Shown { readonly set: string; readonly head: string }

interface History { readonly tip: string; readonly chain: Chain; readonly board: BoardState; readonly changes: readonly ChangeView[] }
/** `tickets`: what it deletes for good, as far as somebody can still read that. */
interface Order { readonly entry: Entry; readonly certain: boolean; readonly tickets: ReadonlySet<string> }
interface Loaded {
  /** Without anything this computer has. */
  readonly missing: RestoreProject['missing'];
  /** Removed in any of the histories. The server carries that out in all of them. */
  readonly gone: ReadonlySet<string>;
  /** Of these, what was only given up in another history because its project key was missing there. Texts that are still here go into the new board, files are lost. */
  readonly givenUp: ReadonlySet<string>;
  readonly withheld: boolean;
  /** Every entry by its hash, with everything the server or this computer has of it. */
  readonly known: ReadonlyMap<string, StoredEntry>;
  /** What the board that is written down is made of. */
  readonly seen: Seen;
  readonly doubtful: ReadonlySet<number>;
  readonly chain: Chain;
  readonly steps: readonly Step[];
  readonly state: BoardState;
  readonly histories: readonly History[];
  /** Entries that belong to no complete history, by history. */
  readonly pieces: readonly (readonly StoredEntry[])[];
  /** How many entries a piece shares with the current history, if its beginning is known. */
  readonly splits: ReadonlyMap<readonly StoredEntry[], number>;
  /** Every readable block with content of a ticket, in all histories. */
  readonly ticketOfBlock: ReadonlyMap<string, string>;
  readonly kindsOf: (stored: StoredEntry) => string[];
  readonly orders: readonly Order[];
  readonly back: ChainHead | null;
  readonly ticketsOf: (entry: Entry) => ReadonlySet<string>;
  readonly nameOf: (ticketId: string) => string;
  readonly title: string;
}

/** Agents whose number the owner has compared since the restore. Only their new keys become members. */
interface Restored { readonly set: string; readonly agents: readonly { readonly agentId: string; readonly projects: readonly string[] }[] }
const FILE = 'restored-agents.json';
const UNCHECKABLE = 'The history of this project is damaged or incomplete in every copy so far. Nobody can check who was allowed to write, so the project stays locked. Set up more agents or computers that have a copy';
const OUTDATED = 'This project still belongs to earlier owner keys. Change it first under "Owner keys and computers"';

const DISPUTED = 'This history contains deletions for good, or a finished restore, signed with a former owner key. They may be forged. Confirm each of them, or continue with another history';
const WITHHELD = 'The server does not show everything this computer has, although it was handed over. Do not finish anything: it would be lost, or what you have deleted would be back. Look again later, and check the server if this stays';
const CHANGED = 'The project was changed since you looked at it. Look at it again';
const CONTENT_WITHHELD = 'The server holds back content and does not say so. Nothing was finished. Look at the project again, and check the server if this stays';
const KEY_WITHHELD = 'The server holds back a project key and does not say so. Nothing was finished. Look at the project again, and check the server if this stays';

/** Somebody with a former owner key can delete for good without any backup, too, and a project key can be gone. */
const isListed = ({ open, aside, disputed, missing }: RestoreProject): boolean => open || aside > 0 || disputed || missing.epochs.length > 0;
const isDisputed = ({ histories }: ProjectRestore): boolean => histories.some(({ current, orders }) => current && orders.length > 0);
const headOf = (entries: readonly Entry[], length = entries.length): ChainHead => {
  const last = entries[length - 1];
  return last === undefined ? { seq: 0, hash: '' } : { seq: last.seq, hash: entryHash(last) };
};
const timeAt = (entries: readonly Entry[], length = entries.length): string => new Date(entries[length - 1]?.time ?? 0).toISOString();
const reviewed = ({ state, histories, pieces, missing, orders, seen, doubtful }: Loaded, set: string, agents: readonly Member[]): ReviewedHead => ({
  ...state.head, review: createHash('sha256').update(JSON.stringify([
    histories.map(({ tip }) => tip).sort(), pieces.map((piece) => piece.map(({ entry }) => entryHash(entry))).sort(), missing, [...seen.held], [...doubtful], orders.map(({ entry, certain }) => [entryHash(entry), certain]).sort(), set, agents.map(({ agentId, keys }) => [agentId, keyId(keys)]).sort(),
  ])).digest('hex'),
});
/** The highest closing number, then the longest one. */
const recommended = (histories: readonly History[]): History => histories.reduce((a, b) => {
  const [x, y] = [a, b].map((each) => each.board.closing?.number ?? 0) as [number, number];
  return y > x || (y === x && b.chain.entries.length > a.chain.entries.length) ? b : a;
});
/** The whole board comes with it, so its removals name what nobody can read any more, and not a ticket that was deleted. */
const isWritten = ({ admin }: Entry): boolean => admin?.close !== undefined || admin?.owner === true;
const closingOf = ({ admin }: Entry): NonNullable<Entry['admin']>['close'] => admin?.close;

/**
 * Leads the owner through a restore of the server: brings back what this computer
 * has, shows what others have delivered, and signs one closing entry per project.
 */
export class Restore {
  constructor(private readonly workspace: Workspace) {}

  private get api(): Workspace['api'] { return this.workspace.api; }
  async status(): Promise<RestoreStatus> {
    const status = await this.api.call<RestoreStatus>('GET', '/restore');
    if (status.projects.every(({ head }) => head !== null)) return status;
    // With other owner keys, the server keeps what this computer delivers, but can never take it
    const owner = await ownerOf(this.api);
    return owner !== null && keyId(owner) === keyId(this.workspace.identity.owner) ? status : { ...status, projects: status.projects.filter(({ head }) => head !== null) };
  }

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
      const last = store.entries(id).filter((entry) => closingOf(entry) !== undefined).at(-1);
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
      histories: [], gaps: [], missing: [], missingEpochs: status.missing.epochs, heldEpochs: [], doubtfulEpochs: [], orders: [], computers: [], agents: [],
    };
    if (status.head === null) {
      const stuck = await this.stuck(status.id);
      const withheld = !stuck.givenUp && await this.isWithheld(status.id);
      const { histories, isKeyLacking } = withheld ? { histories: [], isKeyLacking: false } : await this.beginnings(status.id);
      if (isKeyLacking) return { view: { ...empty, problem: WITHHELD, withheld: true }, agents: [] };
      if (histories.length > 0) return { view: { ...empty, problem: null, name: histories.find(({ board }) => !isNewer(board))?.board.texts['name'] ?? status.id, histories: this.beginningViews(histories) }, agents: [] };
      return { view: { ...empty, problem: withheld ? WITHHELD : UNCHECKABLE, withheld, stuck: withheld ? null : stuck }, agents: [] };
    }
    let loaded: Loaded;
    try {
      loaded = await this.load(status);
    } catch (error) {
      if (!(error instanceof E2eError || error instanceof BoardRuleError || error instanceof TamperError)) throw error;
      return { view: { ...empty, problem: error.message }, agents: [] };
    }
    const { chain, state, histories, pieces, nameOf, ticketsOf, missing, withheld, kindsOf } = loaded;
    const main = chain.entries;
    const best = recommended(histories);
    const listed = this.lastList(main).filter(({ computer }) => computer !== true);
    const ready = this.agentsOf(status.id, state, all.set);
    const isOutdated = chain.isOutdated;
    const others = ready.filter(({ agentId }) => !listed.some((agent) => agent.agentId === agentId));
    const { computer } = this.workspace.identity;
    const later = (id: string, seq: number): boolean => state.tickets.get(id)?.deleted === null && loaded.steps.some((step) => step.entry.seq > seq && !state.refused.has(step.entry.seq) && changesIn(step).some((change) => ticketOf(change) === id));
    let [onlyHere, isUnknown]: [OnlyThere | null, boolean] = [null, isNewer(state)];
    try {
      onlyHere = await this.onlyHere(status.id, loaded);
    } catch (error) {
      if (!(error instanceof BoardRuleError)) throw error;
      // The history it would have to be compared with has newer rules
      isUnknown = true;
    }
    const takeoverAt = (seq: number): string | null => chain.states[seq - 1]?.takeover?.status ?? null;
    const view: ProjectRestore = {
      ...empty, head: reviewed(loaded, all.set, ready), name: loaded.title, deleted: state.deleted !== null, purged: state.purged, until: timeAt(main), takeover: state.takeover?.status ?? null,
      problem: withheld ? WITHHELD : isUnknown ? NEWER : isOutdated ? OUTDATED : null, withheld, missingEpochs: missing.epochs, heldEpochs: [...loaded.seen.held], doubtfulEpochs: [...loaded.doubtful], formerOwner: isOutdated,
      back: loaded.back === null ? null : { ...loaded.back, until: timeAt(main, loaded.back.seq), takeover: takeoverAt(loaded.back.seq) },
      onlyHere,
      steps: this.steps(loaded).map((step) => ({ ...step, until: timeAt(main, step.seq), takeover: takeoverAt(step.seq) })),
      histories: histories.map((each) => {
        const { entries } = each.chain;
        const common = commonOf(entries, main);
        return {
          hash: each.tip, seq: entries.length, closing: each.board.closing?.number ?? 0, newer: isNewer(each.board), current: each.tip === state.head.hash, recommended: each === best, common: headOf(entries, common),
          from: timeAt(entries, Math.min(common + 1, entries.length)), until: timeAt(entries), changes: each.changes.filter(({ seq }) => seq > common),
          orders: this.disputed(entries).map(entryHash), disputed: disputedViews(entries, this.workspace.identity.owner, ticketsOf, nameOf), takeover: each.board.takeover?.status ?? null,
        };
      }),
      gaps: pieces.map((piece) => ({ missingUntil: (piece[0] as StoredEntry).entry.seq - 1, known: piece.map((stored) => ({ seq: stored.entry.seq, kinds: kindsOf(stored) })) })),
      missing: missingViews(loaded),
      orders: loaded.orders.map(({ entry, certain, tickets }) => {
        const split = Math.max(0, ...histories.filter(({ chain: { entries } }) => entries[entry.seq - 1] === entry).map(({ chain: { entries } }) => commonOf(entries, main)));
        return { hash: entryHash(entry), seq: entry.seq, project: entry.admin?.project?.step === 'purge', certain, tickets: [...tickets].map((id) => ({ id, title: nameOf(id), changedLater: later(id, split) })) };
      }),
      // Those of former keys have to be set up again, see `Project.changeOwner`
      computers: isOutdated ? [] : state.members.filter((member) => member.computer === true).map(({ keys, agentId, name }) => ({
        key: keyId(keys), id: agentId, name, fingerprint: fingerprint(keys), own: computer !== undefined && keyId(computer.keys.publicKeys) === keyId(keys),
      })),
      // Also who becomes a member without having been one
      agents: [...listed, ...others].map(({ agentId, name }) => ({ id: agentId, name, ready: ready.some((agent) => agent.agentId === agentId) })),
    };
    return { view, agents: listed.map(({ agentId }) => agentId) };
  }

  /** Members before the restore: a closing entry without them does not make anybody forget who they were. */
  private lastList(main: readonly Entry[]): readonly Member[] {
    return main.flatMap(({ admin }) => (admin?.close === undefined && admin?.access !== undefined ? [admin.access] : [])).at(-1)?.members ?? [];
  }

  /** Complete histories of a project of which none counts on the server. The backup does not have it, or only damaged. */
  private async beginnings(id: string): Promise<{ histories: History[]; isKeyLacking: boolean }> {
    const { api, workspace: { identity } } = this;
    const given = await serverAside(api, id);
    const own = new OwnCopy(this.workspace, id);
    const { others, keys } = own.fill([], given.entries, given.keys);
    const known = new Map(others.map((stored) => [entryHash(stored.entry), stored]));
    const all = others.map(({ entry }) => entry);
    const parents = new Set(all.map(({ prev }) => prev));
    const checked = checkTips(all, Chain.start(id, identity));
    const histories = [...known.keys()].filter((hash) => !parents.has(hash)).flatMap((tip): History[] => {
      const entries: Entry[] = [];
      for (let next = known.get(tip)?.entry; next !== undefined; next = known.get(next.prev)?.entry) entries.push(next);
      const chain = checked(entries.reverse());
      return chain.entries.length === entries.length ? [{ tip, ...readHistory(chain, (hash) => known.get(hash)?.blocks ?? [], keys, identity), chain }] : [];
    });
    return { histories, isKeyLacking: own.isKeyLacking(histories.map(({ chain }) => chain), given.keys) };
  }

  private beginningViews(histories: readonly History[]): HistoryView[] {
    const best = recommended(histories);
    const nameOf = new Map(histories.flatMap(({ changes, board }) => [...titlesOf(changes, board)]));
    return histories.map((each) => {
      const { chain: { entries }, tip, board, changes } = each;
      return {
        hash: tip, seq: entries.length, closing: board.closing?.number ?? 0, newer: isNewer(board), current: false, recommended: each === best, common: headOf(entries, 0), from: timeAt(entries, 1), until: timeAt(entries), changes,
        orders: this.disputed(entries).map(entryHash), disputed: disputedViews(entries, this.workspace.identity.owner, () => new Set(), (ticket) => nameOf.get(ticket) ?? ticket), takeover: board.takeover?.status ?? null,
      };
    });
  }

  private async isWithheld(id: string): Promise<boolean> {
    const own = new OwnCopy(this.workspace, id);
    return own.isWithheld((await serverAside(this.api, id)).entries);
  }

  /** Everything the server has of a project, put together by hash and checked. */
  private async load(status: RestoreProject): Promise<Loaded> {
    const { api, workspace: { identity } } = this;
    const { id } = status;
    // Before the server is asked: whatever is in it then has already arrived there
    const own = new OwnCopy(this.workspace, id);
    const { entries: main, keys } = await serverEntries(api, id);
    const given = await serverAside(api, id);
    const chain = Chain.start(id, identity).with(main.map(({ entry }) => entry));
    // What is missing and which histories there are was said about this one
    if (status.head !== null && chain.states[status.head.seq - 1]?.head.hash !== status.head.hash) throw new BoardRuleError('changed', CHANGED);
    const { others, missing: lacking, withheld: isLacking } = own.combine(chain, main, given.entries, status.missing);
    const filled = own.fill(main, others, [...keys, ...given.keys]);
    const known = new Map([...filled.others, ...filled.counted].map((stored) => [entryHash(stored.entry), stored]));
    const read = (tip: Chain): Omit<History, 'chain'> & { steps: Step[]; fitting: Fitting } => ({ tip: tip.head.hash, ...readHistory(tip, (hash) => known.get(hash)?.blocks ?? [], filled.keys, identity) });
    const parents = new Set([...known.values()].map(({ entry }) => entry.prev));
    const checked = checkTips([...known.values()].map(({ entry }) => entry), chain);
    const first = read(chain);
    const histories: History[] = [{ ...first, chain }];
    const pieces: StoredEntry[][] = [];
    const splits = new Map<readonly StoredEntry[], number>();
    for (const tip of [...known.keys()].filter((hash) => hash !== chain.head.hash && !parents.has(hash))) {
      const entries: StoredEntry[] = [];
      for (let next = known.get(tip); next !== undefined; next = known.get(next.entry.prev)) entries.unshift(next);
      // As far as it can be checked. A member list that is gone everywhere ends it
      const all = entries.map(({ entry }) => entry);
      const reached = checked(all);
      const { length } = reached.entries;
      const common = commonOf(all, chain.entries);
      if (length > common) histories.push({ ...read(reached), chain: reached });
      const rest = entries.slice(Math.max(length, common));
      if (rest.length > 0 && rest.some(({ entry }) => this.isFromOwner(entry) || isFromMember(chain.entries, entry))) {
        pieces.push(rest);
        if (all[0]?.seq === 1) splits.set(rest, common);
      }
    }
    const { board: state } = first;
    // The server carries out what any confirmed history has removed, whichever one goes on
    const gone = new Set(histories.filter((each) => !each.chain.isOutdated).flatMap((each) => [...each.chain.access.removed]));
    const givenUp = new Set(histories.flatMap((each) => each.chain.entries.flatMap(({ admin }) => {
      const epochs = new Set(admin?.lostEpochs);
      return epochs.size === 0 ? [] : (admin?.remove?.blocks ?? []).filter((block) => !state.removed.has(block) && epochs.has(each.chain.entries[(each.chain.placeOf(block)?.seq ?? 0) - 1]?.epoch ?? 0));
    })));
    const isGone = histories.some((each) => each.chain.access.purged && !each.chain.isOutdated);
    const withheld = isLacking || (!isGone && own.isKeyLacking(histories.slice(1).map((each) => each.chain), [...keys, ...given.keys]));

    // What an order deletes is only in the encrypted part, or follows from the blocks it names
    const every = openKeys(id, filled.keys, identity);
    const opened = new Map([...known].map(([hash, stored]) => [hash, openAny(stored, every)]));
    const ticketOfBlock = new Map([...opened.values()].flatMap(blocksOfTickets));
    const ticketsOf = (entry: Entry): Set<string> => {
      const found = opened.get(entryHash(entry));
      const named = found === undefined ? [] : changesIn(found).filter(({ kind }) => kind === 'ticket.purge').map(({ objectId }) => objectId);
      // With them go entries that never counted. Only if nothing can be read, the blocks have to say it
      return new Set(named.length > 0 ? named : isWritten(entry) ? [] : (entry.admin?.remove?.blocks ?? []).flatMap((block) => ticketOfBlock.get(block) ?? []));
    };
    const orders = new Map<string, Order>();
    const add = (entry: Entry, certain: boolean): void => {
      const hash = entryHash(entry);
      const isKnown = chain.states[entry.seq - 1]?.head.hash === hash;
      if (isKnown || !isRemoving(entry) || !this.isFromOwner(entry) || (state.purged && !chain.isOutdated)) return;
      const tickets = ticketsOf(entry);
      const isProject = entry.admin?.project?.step === 'purge';
      const isOpen = (block: string): boolean => chain.placeOf(block) !== undefined && !state.removed.has(block);
      if (!isProject && ![...tickets].some((ticket) => chain.isOutdated || !isPurgedIn(state, ticket)) && !(tickets.size === 0 && !isWritten(entry) && entry.admin?.remove?.blocks.some(isOpen) === true)) return;
      orders.set(hash, { entry, tickets, certain: certain || orders.get(hash)?.certain === true });
    };
    // A former key counts only up to the transition, and the end of such a history shows the current one
    for (const each of histories.slice(1)) for (const entry of each.chain.entries) add(entry, !each.chain.isOutdated);
    for (const { entry } of pieces.flat()) add(entry, false);
    for (const entry of this.disputed(chain.entries).filter(isRemoving)) orders.set(entryHash(entry), { entry, tickets: ticketsOf(entry), certain: false });
    const isBlocked = histories.every((each) => this.disputed(each.chain.entries).length > 0);
    const shared = Math.min(...histories.map((each) => commonOf(each.chain.entries, chain.entries)), ...isBlocked ? this.disputed(chain.entries).map(({ seq }) => seq - 1) : []);
    const titles = new Map([...histories].reverse().flatMap(({ changes, board }) => [...titlesOf(changes, board)]));
    const name = isNewer(state) ? undefined : state.texts['name'] ?? first.changes.filter(({ kind, texts }) => kind.startsWith('project.') && texts['name'] !== undefined).at(-1)?.texts['name'];
    const { keys: keysHere, replaced, useless, doubtful } = first.fitting;
    const { removed } = state;
    // Calculated like the one that is going to be written down, but only from what is here now
    const whole = chain.steps((entry, hash) => (known.get(hash)?.blocks ?? []).map((data, index) => (removed.has(entry.blocks[index]?.id as string) ? null : data)), keysHere);
    // With a key that opens nothing, the entries would be unreadable for good, although they look saved
    const held = new Set([...lacking.epochs.filter((epoch) => keysHere.has(epoch) && !useless.has(epoch)), ...replaced]);
    const missing = { ...lacking, epochs: lacking.epochs.filter((epoch) => !held.has(epoch)) };
    const seen = { entries: known, keys: keysHere, held, board: buildBoard(id, identity.owner, whole, recovering(removed)) };
    // A piece belongs to no checked history, so it can come after a change of the rules nobody sees
    const isHidden = histories.some(({ board }) => isNewer(board)) || pieces.flat().some(({ entry }) => (entry.admin?.rules ?? 0) > RULES && this.isFromOwner(entry));
    return {
      seen, doubtful, missing, gone, givenUp, withheld, known, ticketOfBlock, splits, chain, state, histories, pieces, ticketsOf, steps: first.steps, orders: [...orders.values()], back: isBlocked && shared > 0 ? headOf(chain.entries, shared) : null,
      nameOf: (ticketId) => titles.get(ticketId) ?? ticketId, title: name ?? id, kindsOf: (stored) => [...decisionsOf(stored.entry), ...isHidden ? [] : changesIn(opened.get(entryHash(stored.entry)) ?? openAny(stored, every)).map(({ kind }) => kind)],
    };
  }

  private disputed(entries: readonly Entry[]): Entry[] { return disputedOf(entries, this.workspace.identity.owner); }

  private steps({ chain: { entries: main }, histories }: Loaded): (ChainHead & { order: string | null })[] {
    const common = Math.min(...histories.map(({ chain: { entries } }) => commonOf(entries, main)));
    const isBlocked = histories.every((each) => this.disputed(each.chain.entries).some(({ seq }) => seq > common));
    return [
      ...this.disputed(main).filter(({ seq }) => seq <= common).map((entry) => ({ ...headOf(main, entry.seq - 1), order: entryHash(entry) })),
      ...(isBlocked && histories.length > 1 && common > 0 ? [{ ...headOf(main, common), order: null }] : []),
    ];
  }

  private isFromOwner(entry: Entry): boolean {
    const { owner, former = [] } = this.workspace.identity;
    return [owner, ...former].some((keys) => isEntrySigned(entry, keys));
  }

  /** The entry itself is signed by the owner, even if nobody can check what came after it. */
  private async stuck(id: string): Promise<NonNullable<ProjectRestore['stuck']>> {
    const { entries: [first] } = await this.api.call<{ entries: Entry[] }>('GET', route`/restore/projects/${id}/chain?after=0`);
    // Signed as well, but the start of another project says nothing about this one
    const takeover = first?.projectId === id && first.seq === 1 && this.isFromOwner(first) ? first.admin?.takeover : undefined;
    const source = takeover?.step === 'start' ? takeover.source : undefined;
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

  /** Another history goes on, or the last entry before the first disputed decision the owner refuses, that is not in `confirmed`. It only counts for the clients with the closing entry. `shown`: refused if anything else is there by now. */
  async choose(id: string, hash: string, confirmed: readonly string[] = [], shown?: Shown): Promise<void> {
    const { set, projects } = await this.status();
    const found = projects.find((project) => project.id === id);
    if (found === undefined) throw new BoardRuleError('not_found', 'Project not found');
    if (shown !== undefined && (shown.set !== set || shown.head !== (found.head?.hash ?? ''))) throw new BoardRuleError('changed', CHANGED);
    if (found.head === null) {
      if (await this.isWithheld(id)) throw new BoardRuleError('invalid', WITHHELD);
      const { histories, isKeyLacking } = await this.beginnings(id);
      if (isKeyLacking) throw new BoardRuleError('invalid', WITHHELD);
      const beginning = histories.find(({ tip }) => tip === hash);
      if (beginning === undefined) throw new BoardRuleError('changed', 'This history is not there any more. Look at the project again');
      if (!this.disputed(beginning.chain.entries).every((entry) => confirmed.includes(entryHash(entry)))) throw new BoardRuleError('invalid', DISPUTED);
      await this.api.call('PUT', route`/restore/projects/${id}/choice`, { hash, set, head: '' });
      return;
    }
    const loaded = await this.load(found);
    // The server compares as well, but it may only get the head the owner has seen
    if (loaded.chain.head.hash !== found.head.hash) throw new BoardRuleError('changed', CHANGED);
    const { histories, withheld } = loaded;
    if (withheld) throw new BoardRuleError('invalid', WITHHELD);
    const isRefused = (each: History): boolean => !this.disputed(each.chain.entries).every((entry) => confirmed.includes(entryHash(entry)));
    const start = histories.every(isRefused) ? this.steps(loaded).find(({ order }) => order === null || !confirmed.includes(order)) : undefined;
    const history = histories.find(({ tip }) => tip === hash);
    if (history === undefined && start?.hash !== hash) throw new BoardRuleError('changed', 'This history is not there any more. Look at the project again');
    if (history !== undefined && isRefused(history)) throw new BoardRuleError('invalid', DISPUTED);
    await this.api.call('PUT', route`/restore/projects/${id}/choice`, { hash, set, head: found.head.hash });
  }

  /**
   * Changing the owner of a project confirms the deletions and closing entries in it,
   * so the owner has looked at each of them first, also without a restore. `head` is
   * the end of the history that is changed then. Project keys that are gone are
   * decided first as well. Returns what `changeOwner` needs if a signed one is wrong.
   */
  async requireUndisputed(id: string, confirmed: readonly string[] = [], head?: ChainHead): Promise<Seen | undefined> {
    const found = (await this.status()).projects.find((project) => project.id === id && project.head !== null);
    // Also if the server says nothing about it
    const loaded = found === undefined ? undefined : await this.load(found);
    const entries = loaded?.chain.entries ?? this.workspace.store.entries(id);
    if (head !== undefined && headOf(entries).hash !== head.hash) throw new BoardRuleError('changed', 'The project was changed since you looked at it. Compare its members again');
    if (!this.disputed(entries).every((entry) => confirmed.includes(entryHash(entry)))) throw new BoardRuleError('invalid', `${DISPUTED}. Both are on the page about the restored backup`);
    if (loaded?.chain.isOutdated !== true) return undefined;
    const { missing, seen } = loaded;
    if (missing.epochs.length > 0 || [...seen.held].some((epoch) => found?.missing.epochs.includes(epoch) === true)) throw new BoardRuleError('invalid', 'A project key is missing. Wait for more computers, or decide on the page about the restored backup how it goes on');
    return seen.held.size > 0 ? seen : undefined;
  }

  /** Signs what the owner has decided about one project. */
  async close(id: string, { head, computers = [], orders: chosen = [], acceptLost = false, acceptGaps = false, acceptOnlyHere, confirmOwner = false }: Decision): Promise<Project> {
    const status = await this.status();
    const found = status.projects.find((project) => project.id === id);
    if (found === undefined) throw new BoardRuleError('not_found', 'Project not found');
    const loaded = await this.load(found);
    const { state, chain, histories, pieces, orders, missing, gone, withheld, ticketOfBlock, splits, seen, doubtful } = loaded;
    if (withheld) throw new BoardRuleError('invalid', WITHHELD);
    // The whole board is written down, and this version cannot say what belongs to it
    const isPurging = orders.some(({ entry }) => entry.admin?.project?.step === 'purge' && chosen.includes(entryHash(entry)));
    if (isNewer(state) && !isPurging) throw new BoardRuleError('forbidden', NEWER);
    const isFormer = chain.isOutdated;
    if (isFormer && !confirmOwner) throw new BoardRuleError('forbidden', OUTDATED);
    const own = this.disputed(chain.entries).map(entryHash);
    if (!own.every((hash) => chosen.includes(hash))) throw new BoardRuleError('invalid', DISPUTED);
    await this.lookForRemoved(status.set);
    const agents = this.agentsOf(id, state, status.set);
    if (state.head.hash !== head.hash || reviewed(loaded, status.set, agents).review !== head.review) throw new BoardRuleError('changed', CHANGED);
    if (pieces.length > 0 && !acceptGaps) throw new BoardRuleError('invalid', 'Entries of another history are missing. Wait for more computers, or confirm that they are lost');
    const onlyHere = await this.onlyHere(id, loaded);
    if (onlyHere !== null && onlyHere.digest !== acceptOnlyHere) throw new BoardRuleError('invalid', 'This history has no release of the takeover, so what only the new project has would be hidden. Save it in another project first, or confirm that you give it up');
    const purges = orders.filter(({ entry }) => chosen.includes(entryHash(entry)) && !own.includes(entryHash(entry)));
    if (orders.some((order) => order.certain && !purges.includes(order))) throw new BoardRuleError('invalid', 'What was deleted for good stays deleted. Look at the project again');
    const purged = new Set(purges.flatMap(({ tickets }) => [...tickets]));
    const purge = {
      project: purges.some(({ entry }) => entry.admin?.project?.step === 'purge'), tickets: purged,
      // Its content may be in blocks nobody can assign to a ticket any more, or only in another history
      blocks: [
        ...[...gone, ...purges.flatMap(({ entry }) => entry.admin?.remove?.blocks ?? [])].filter((block) => chain.placeOf(block) !== undefined || ticketOfBlock.has(block)),
        ...[...ticketOfBlock].filter(([, ticket]) => purged.has(ticket) || isPurgedIn(state, ticket)).map(([block]) => block),
      ],
    };
    const isGone = purge.project;
    const isLeft = ({ ticketId }: MissingView): boolean => ticketId === null || !purge.tickets.has(ticketId);
    const epochs = state.purged || isGone ? [] : missing.epochs;
    if (!isGone && doubtful.size > 0 && !acceptLost) throw new BoardRuleError('invalid', 'A project key was signed before the known one, and the server does not show it. Look with another computer first, or confirm that you give up what does not open');
    if (!isGone && missingViews(loaded).filter(isLeft).length + epochs.length > 0 && !acceptLost) throw new BoardRuleError('invalid', 'Content is missing. Wait for more computers, or confirm that it is lost');
    const dropped = this.droppedClosings(chain.entries, histories.slice(1).map((each) => each.chain.entries), pieces, splits);
    // Also those that cannot be named, so that none of their clients follows by itself
    const closings = [...histories.flatMap((each) => each.chain.entries), ...pieces.flat().map(({ entry }) => entry).filter((entry) => this.isFromOwner(entry))];
    const number = closings.reduce((most, entry) => Math.max(most, closingOf(entry)?.number ?? 0), 0) + 1;
    const members = state.purged ? [] : this.membersOf(state, agents, isFormer ? [] : computers);
    await this.workspace.readAgain(id, async (project) => {
      // Another answer of the server than the one before
      if (project.state.head.hash !== head.hash) throw new BoardRuleError('changed', CHANGED);
      // Named as missing or given: otherwise every other client would find out only after the signature
      if (!state.purged && !isGone && project.unopened().some((epoch) => !epochs.includes(epoch) && !seen.held.has(epoch))) throw new BoardRuleError('invalid', KEY_WITHHELD);
      // The same for content, which would be written down as gone without a word
      const named = new Set([...missing.blocks.map((block) => block.id), ...gone]);
      if (!state.purged && !isGone && project.unexplained.some((block) => !named.has(block))) throw new BoardRuleError('invalid', CONTENT_WITHHELD);
      // The change to the new keys comes first and names the lost ones already
      if (isFormer) await project.changeOwner(new Set(computers), head, isGone ? missing.epochs : epochs, seen);
      // Nothing but this change may have come in between
      const last = project.entries.at(-1) as Entry;
      if (isFormer && !(last.admin?.owner === true && last.prev === head.hash)) throw new BoardRuleError('changed', CHANGED);
      await project.close({ number, set: status.set, missing: missing.blocks.map((block) => block.id), dropped, lostEpochs: isFormer ? [] : epochs, members, purge }, isFormer ? project.state.head : head, seen);
    }, true);
    return this.workspace.open(id);
  }

  private async onlyHere(id: string, { state, histories }: Loaded): Promise<OnlyThere | null> {
    const { takeover, purged } = state;
    if (purged || takeover?.status === 'released' || !histories.some(({ board }) => board.takeover?.status === 'released')) return null;
    const source = takeover?.source ?? histories.flatMap(({ board }) => board.takeover?.source ?? [])[0] as string;
    // What only a newer version understands cannot be compared, and `close` refuses such a project
    if (isNewer(state)) return null;
    const found = await onlyThere(this.workspace, id, source);
    return found.tickets.length === 0 ? null : found;
  }

  /**
   * Every closing entry that is known and not part of the chosen history, or its clients would not follow.
   * Where nobody knows the entries before it, nobody knows the common one either. The first entry then stands
   * for that, never a guess: a client that shares more does not follow, and brings the missing entries.
   */
  private droppedClosings(main: readonly Entry[], complete: readonly (readonly Entry[])[], pieces: readonly (readonly StoredEntry[])[], splits: ReadonlyMap<readonly StoredEntry[], number>): DroppedClosing[] {
    const dropped = new Map<string, DroppedClosing>();
    const add = (entry: Entry, common: ChainHead): void => {
      const closing = closingOf(entry);
      if (closing !== undefined && !dropped.has(entryHash(entry)) && this.isFromOwner(entry)) dropped.set(entryHash(entry), { number: closing.number, hash: entryHash(entry), common });
    };
    const commons = complete.map((entries) => commonOf(entries, main));
    // Another beginning has nothing in common that could be named. Only its number is used up
    complete.forEach((entries, index) => { const common = commons[index] as number; if (common > 0) for (const entry of entries.slice(common)) add(entry, headOf(main, common)); });
    for (const piece of pieces) {
      const split = splits.get(piece) ?? 1;
      if (split > 0) for (const { entry } of piece) add(entry, headOf(main, split));
    }
    return [...dropped.values()];
  }

  /** This computer, the ones the owner has compared, and agents that were set up again. */
  private membersOf(state: BoardState, agents: readonly Member[], computers: readonly string[]): Member[] {
    const { computer } = this.workspace.identity;
    const own = computer === undefined ? [] : [memberOf(computer)];
    const isOwn = (keys: PublicKeys): boolean => own.some((member) => keyId(member.keys) === keyId(keys));
    return [
      ...state.members.filter((member) => member.computer === true && computers.includes(keyId(member.keys)) && !isOwn(member.keys)),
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
  const all = new Map<string, string>();
  for (const id of store.projectIds()) {
    // Removed from one project, it can still belong to another
    const found = new Map<string, string>();
    let before: readonly Member[] = [];
    for (const { admin } of store.entries(id)) {
      const list = admin?.access;
      if (list === undefined) continue;
      if (admin?.close === undefined) for (const { agentId } of before) found.delete(agentId);
      for (const { agentId, name, computer } of list.members) if (computer !== true) found.set(agentId, name);
      before = list.members;
    }
    for (const [agentId, name] of found) all.set(agentId, name);
  }
  for (const { id } of known) all.delete(id);
  return [...all].map(([id, name]) => ({ id, name }));
}

/** Projects that wait for the owner after a restore, also those the server does not know any more, whatever else is open. */
export async function waitingProjects(workspace: Workspace): Promise<Set<string>> {
  const { projects } = await new Restore(workspace).status();
  const open = projects.filter((project) => project.open && !(project.head === null && workspace.directory.isGivenUp(project.id))).map(({ id }) => id);
  const listed = new Set(projects.map(({ id }) => id));
  return new Set([...open, ...workspace.store.projectIds().filter((id) => !listed.has(id) && !workspace.directory.isGivenUp(id))]);
}

/** What is known about the missing blocks, by change. Blocks without content do not matter to anybody. */
function missingViews({ missing, gone, givenUp, steps, nameOf, state }: Pick<Loaded, 'missing' | 'gone' | 'givenUp' | 'steps' | 'nameOf' | 'state'>): MissingView[] {
  const found = new Map<string, MissingView>();
  const files = steps.flatMap(({ entry: { seq }, content }) => (content === 'gone' || !('changes' in content) ? [] : content.changes.flatMap(({ file }) => (file?.blocks ?? []).filter((id) => givenUp.has(id)).map((id) => ({ id, seq })))));
  for (const { id, seq } of [...missing.blocks, ...files]) {
    if (gone.has(id) && !givenUp.has(id)) continue;
    const step = steps[seq - 1];
    const about = { seq, time: new Date(step?.entry.time ?? 0).toISOString() };
    if (step === undefined || isNewer(state) || step.content === 'gone' || !('changes' in step.content)) {
      found.set(String(seq), { ...about, kind: null, ticketId: null, title: '' });
      continue;
    }
    const index = step.content.changes.findIndex(({ blocks }) => blocks.includes(id));
    const change = changesIn(step)[index];
    if (change === undefined) continue;
    const ticketId = ticketOf(change);
    found.set(`${String(seq)}/${String(index)}`, { ...about, kind: change.kind, ticketId, title: ticketId === null ? '' : nameOf(ticketId) });
  }
  return [...found.values()];
}

/** Garbage that nobody of this project has signed must not stop the owner. */
const isFromMember = (main: readonly Entry[], entry: Entry): boolean => main.some(({ admin }) => admin?.access?.members.some(({ keys }) => isEntrySigned(entry, keys)) === true);
