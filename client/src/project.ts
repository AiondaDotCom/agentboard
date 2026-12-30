import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { AccessError, type AccessState } from '../../src/e2e/access.js';
import { blockHash, FORMAT } from '../../src/e2e/block.js';
import {
  BoardRuleError, boundsOf, emptyBoard, instructionField, ORIGIN, parseChange, titleField, type BoardState, type BoardTicket, type Change, type FileRef, type Text,
} from '../../src/e2e/board.js';
import { newKey } from '../../src/e2e/cipher.js';
import { E2eError, type Encodable } from '../../src/e2e/encoding.js';
import { entryHash, isCardSigned, NewerFormatError, parseCard, signCard, signEntry, type Admin, type ChainHead, type Entry, type Member } from '../../src/e2e/entry.js';
import { unwrapProjectKey, wrapProjectKey, wrappedKeyHash, type WrappedKey } from '../../src/e2e/wrapped-key.js';
import { applyEntry, buildBoard, openEntry, stateChanges, type OpenedEntry, type Step } from '../../src/e2e/history.js';
import { keyId, parsePublicKeys, type KeyPair, type PublicKeys } from '../../src/e2e/keys.js';
import { OwnerChangedError } from '../../src/e2e/owner-change.js';
import { openFile, pack, type OpenedChange, type PackedChange } from '../../src/e2e/payload.js';
import type { StoredEntry } from '../../src/e2e/wire.js';
import { MAX_COLUMN_INSTRUCTION, type ColumnDef } from '../../src/types.js';
import { Api, ServerError } from './api.js';
import { Chain, entryIn, withBlocks } from './chain.js';
import { Directory } from './directory.js';
import { memberOf } from './computer.js';
import { commonOf, Past, reportBack, serverAside } from './past.js';
import { PreparedAgents } from './prepared-agents.js';
import { hasTimeLeft, isWorthAnotherAttempt, requireAgent } from './plain-operations.js';
import { currentFirst, isNewer, NEWER, openAny, openKeys } from './reading.js';
import { hasLess, recovering, repaired } from './repaired.js';
import { checkSize } from './size.js';
import { route } from './route.js';
import { isRefusal, told, UncertainError } from './repeated.js';
import { OtherCopyError, Store, type Identity } from './store.js';

/** The server hides, changes or invents something. Nothing is written until this is cleared up. */
export class TamperError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(`Do not trust this server right now: ${message}`, options);
    this.name = 'TamperError';
  }
}

/** An order of the owner would make an entry that counts unreadable. Its content stays here, and nothing goes on by itself. */
class RemovedHeadError extends TamperError {}

/** Entries of a takeover have at least so many blocks. */
export const TAKEOVER_BLOCKS = 64;
const COMPLETE_ID = 36;
const OUTDATED = 'This project still belongs to the earlier keys of the owner, so it can only be read. Whoever has those keys could have forged its history and members. The owner has to change it to the new keys first';
/** The data set of the server when this computer loaded its first project. */
const NEW_COMPUTER = 'new-computer.json';

/** Whoever confirms must be a person, and must know the fingerprint from somewhere else than this server. */
const unconfirmed = (role: Identity['role']): OwnerChangedError => new OwnerChangedError(role === 'owner'
  ? 'The keys of the owner were changed on another computer. Lock this one and unlock it with two of the new factors'
  : 'The owner has new keys, or somebody claims that. Nothing is written until a person has compared the new fingerprint with the owner and entered it here: "agentboard-client replace-owner" in a terminal. An AI must not do this');

/** Whether these orders come with the whole board. */
/** What the owner has looked at before a signature, put together from the server and this computer. */
export interface Seen {
  /** By hash, with every block that is known. */
  readonly entries: ReadonlyMap<string, StoredEntry>;
  /** By epoch. A key can be here for former keys of the owner only. */
  readonly keys: ReadonlyMap<number, Uint8Array>;
  /** Epochs of which the server has no key for the owner any more, or a wrong one, but this computer has it. They are wrapped again. */
  readonly held: ReadonlySet<number>;
  /** The board all of that leads to. */
  readonly board: BoardState;
}
/** Nobody signs that something is gone which was readable a moment ago, whatever the reason is. `purged` was deleted on purpose. */
function requireAll(written: BoardState, seen?: Seen, purged: ReadonlySet<string> = new Set()): BoardState {
  if (seen !== undefined && hasLess(written, seen.board, purged)) throw new BoardRuleError('changed', 'Something that could still be read would be missing in the new board. Nothing was signed. Look at the project again');
  return written;
}

const isState = (admin: Admin | undefined): boolean => admin?.close !== undefined || admin?.owner === true;

const takeoverRunning = (): BoardRuleError => new BoardRuleError('takeover_running', 'This project is still being taken over. Nothing can be changed until the owner releases it');

interface Draft {
  /** The computer or agent that writes, or the owner. */
  readonly author: KeyPair;
  changes: PackedChange[];
  admin?: Admin;
  epoch: number;
  keys: WrappedKey[];
  /** Key of a new epoch. Used from the moment the server has accepted the change. */
  key?: Uint8Array;
  /** Keys of earlier epochs that are wrapped again for everyone, see `Seen.held`. */
  held?: ReadonlyMap<number, Uint8Array>;
  /** Blocks the entry has at least. */
  count?: number;
  /** The time the caller was already told. */
  time?: number;
}
type Build = (draft: Draft) => Draft | Promise<Draft>;
type Texts = Readonly<Record<string, string>>;
type Values = Readonly<Record<string, Encodable>>;

/** Who signs a change. Only the owner decides about members, restores, approves and deletes for good. */
export type Writer = 'owner' | 'member' | 'new owner';

/** `count`: blocks of its first entry, the same as of all others that follow. */
export interface TakeoverStart { readonly source: string; readonly origin: string; readonly count?: number }
/** One thing of a takeover, see take-over.ts. */
export interface TakeoverItem {
  readonly kind: 'ticket.create' | 'comment.create' | 'draft.save' | 'draft.screenshot' | 'diagram.save' | 'ticket.delete';
  readonly objectId: string;
  readonly parentId?: string;
  readonly texts?: Texts;
  readonly values?: Values;
  readonly file?: Uint8Array;
}

export interface NewTicket {
  title: string; description?: string | undefined; blockedReason?: string | undefined; column?: string | undefined;
  priority?: string | undefined; workType?: string | null | undefined; group?: string | null | undefined; assignee?: string | null | undefined; dependsOn?: string[] | undefined;
}
export type TicketUpdate = { [K in keyof NewTicket]?: NewTicket[K] | undefined };

/** Gone in every copy after a restore, and the owner has accepted that. */
export const LOST = '⚠ This content was lost when a backup was restored';
/** A text of the board, as people and agents see it. */
export const textOf = (text: Text | undefined): string => (text === null ? LOST : text ?? '');
const RESTORED = 'The server was restored from a backup, and the owner has decided how this project goes on. This copy was changed to that. Look at the project again before you change anything';
const TOO_LATE = 'Somebody else was faster, and this call has taken too long for another attempt. Nothing was changed. Make the same call again';
const TEXTS = ['title', 'description', 'blockedReason'];

/** Without `instruction`, the stored one stays. */
export type ColumnUpdate = Omit<ColumnDef, 'instruction'> & { readonly instruction?: string | undefined };

/** Checked as on the server. Undefined if the caller left it out, empty to delete it. */
function instructionOf({ id, instruction }: ColumnUpdate): string | undefined {
  if (instruction !== undefined && instruction.trim().length > MAX_COLUMN_INSTRUCTION) throw new BoardRuleError('invalid', `Invalid instruction for column "${id}" – must be text of at most ${String(MAX_COLUMN_INSTRUCTION)} characters`);
  return instruction?.trim();
}

function columnTexts(columns: readonly ColumnUpdate[]): Record<string, string> {
  return Object.fromEntries(columns.flatMap((column): [string, string][] => {
    const instruction = instructionOf(column) ?? '';
    const title: [string, string] = [titleField(column.id), column.title];
    return instruction === '' ? [title] : [title, [instructionField(column.id), instruction]];
  }));
}

/** What the first entry of a project says. */
export const startOf = (name: string, description: string, columns: readonly ColumnUpdate[]): Record<string, unknown> => ({ name, description, ...columnTexts(columns), columns: columns.map(({ id }) => id) });

/** What the owner decides about a restored project, see `restore.ts`. */
export interface Ending extends Omit<NonNullable<Admin['close']>, 'number' | 'lost'> {
  readonly number: number;
  readonly lostEpochs: readonly number[];
  readonly members: readonly Member[];
  /** Blocks nobody has. Whatever is not removed for good anyway is noted as lost. */
  readonly missing: readonly string[];
  /** Deleted for good in another history. */
  readonly purge: { readonly project: boolean; readonly tickets: ReadonlySet<string>; readonly blocks: readonly string[] };
}

/** Blocks that only exist while `together` prepares an entry. */
type Staged = ReadonlyMap<string, Uint8Array>;
/** Stands for a block in a prepared entry. */
const stagedName = (index: number): string => `staged-${String(index)}`;

/** What reading the encrypted changes back would give. */
function openedOf(changes: readonly PackedChange[]): OpenedChange[] {
  return changes.map(({ head, content, file }, index) => ({
    head, blocks: [], ...(content === undefined ? {} : { content: JSON.parse(JSON.stringify(content)) as Record<string, unknown> }),
    ...(file === undefined ? {} : { file: { blocks: [stagedName(index)], length: file.length } }),
  }));
}

/** An entry of a history with what can be read of it. */
type StepAt = (seq: number) => Step | undefined;

/** One encrypted project: checks everything the server sends and signs everything it gets. */
export class Project {
  private chain: Chain;
  private steps: Step[] = [];
  private current: BoardState;
  /** Blocks this copy does not have. */
  private absent = new Set<string>();
  private readonly projectKeys = new Map<number, Uint8Array>();
  /** Files that were given up as lost and that somebody wanted to see, by their first block, with their entry. */
  private readonly wantedAgain = new Map<string, number>();
  private readonly askedFor = new Set<string>();
  private queue: Promise<unknown> = Promise.resolve();
  /** Something failed between the disk and the memory, so nobody knows how much of it is saved. */
  private isStale = false;
  /** What the listeners know. Another program can have saved entries that this one only reads. */
  private told: Chain;
  private readonly listeners = new Set<(entry: Entry) => void>();
  /** Everything that can open a project key: current and former keys of the owner, or the one of the agent. */
  private readonly ownKeys: ReadonlyMap<string, KeyPair>;
  private readonly staged: Staged = new Map();

  /** Other histories and what is known about them. */
  readonly past: Past;

  /** With `isTolerant`, content may be missing: only for the owner, who decides about that after a restore. */
  constructor(readonly id: string, private readonly identity: Identity, private readonly api: Api, private readonly store: Store, private readonly isTolerant = false) {
    this.past = new Past(id, api, store, identity);
    this.chain = Chain.start(id, identity);
    this.current = emptyBoard(id, identity.owner);
    this.ownKeys = new Map([identity.keys, ...identity.formerKeys ?? []].map((pair) => [keyId(pair.publicKeys), pair]));
    this.readCopy();
    this.told = this.chain;
  }

  /** `work` changes the disk, then the memory. In memory all of it happens or nothing, and after an error the copy is read again before anything else. */
  private installing(work: () => void): void {
    const { chain, steps, current, absent } = this;
    const keys = [...this.projectKeys];
    this.isStale = true;
    try {
      work();
      this.isStale = false;
    } catch (error) {
      Object.assign(this, { chain, steps, current, absent });
      this.projectKeys.clear();
      for (const [epoch, key] of keys) this.projectKeys.set(epoch, key);
      throw error;
    }
    this.tellNew();
  }

  /** Every entry once and in order, wherever it came from. Of another history, everything after the common part is new. */
  private tellNew(): void {
    const { told, chain } = this;
    const isLonger = told.head.seq === 0 || chain.states[told.head.seq - 1]?.head.hash === told.head.hash;
    this.told = chain;
    for (const entry of chain.entries.slice(isLonger ? told.head.seq : commonOf(told.entries, chain.entries))) for (const listener of this.listeners) this.tell(listener, entry);
  }

  private readAgain(): void {
    this.installing(() => {
      this.projectKeys.clear();
      this.readCopy();
    });
  }

  private readCopy(): void {
    const { id, identity, store } = this;
    this.chain = Chain.start(id, identity).with(store.entries(id), ({ seq }, error) => {
      throw new Error(`The local copy of project ${id} is damaged at entry ${String(seq)}. ${(error as Error).message}`, { cause: error });
    });
    const { access } = this.chain;
    // What is only in this copy, because it was deleted for good on the server, has to stay readable
    const own = this.past.keys().filter((key) => this.ownKeys.has(key.recipient) && access.wrappedKeys.get(`${String(key.epoch)}/${key.recipient}`) === wrappedKeyHash(key));
    for (const [epoch, key] of this.unwrap(access, own)) this.projectKeys.set(epoch, key);
    this.rebuild();
    // The program may have ended between saving a deletion and carrying it out
    if (this.removeGone()) this.rebuild();
  }

  /** The whole board again, only from what is still there. Every copy has to come to the same result. */
  private rebuild(): void {
    this.absent = new Set();
    this.steps = this.chain.steps((entry, hash) => {
      const blocks = this.store.blocks(this.id, { entry, hash });
      blocks.forEach((data, index) => { if (data === null) this.absent.add(entry.blocks[index]?.id as string); });
      return blocks;
    }, this.projectKeys);
    this.current = buildBoard(this.id, this.identity.owner, this.steps);
    // With former keys of the owner, the deletion may be forged
    if (!this.isOutdated) this.past.removeTickets(this.current);
  }

  /** With newer rules only who belongs to it, and whether it is deleted: nobody here knows what the content means. */
  get state(): BoardState {
    if (!this.isNewer) return this.current;
    const { projectId } = this.current;
    return { ...this.current, columns: [], texts: { name: projectId }, tickets: new Map(), pending: [], refused: new Map() };
  }
  private get isNewer(): boolean { return isNewer(this.current); }
  /** Before content is shown or changed. */
  requireKnownRules(): void { if (this.isNewer) throw new BoardRuleError('forbidden', NEWER); }
  get entries(): readonly Entry[] { return this.chain.entries; }

  /** What an entry did to the board. Nothing if it does not count or cannot be read. */
  changesAt(seq: number): readonly Change[] { return this.isNewer ? [] : this.changesIn(seq); }

  private changesIn(seq: number): readonly Change[] {
    const step = this.steps[seq - 1];
    if (step === undefined || step.content === 'gone' || !('changes' in step.content) || this.current.refused.has(seq)) return [];
    try {
      return step.content.changes.map((change) => parseChange(change, seq, step.entry.epoch));
    } catch {
      // Malformed, and from before a written down board that does not name it
      return [];
    }
  }

  /** Without what `together` has only prepared. Its view inherits this. */
  readonly saved: Project = this;
  /** How many changes `together` has prepared so far. */
  readonly prepared: number = 0;
  /** Hash of the entry `together` has prepared, and of the one it became. */
  private readonly became: { readonly prepared: string; readonly saved: string } | undefined;
  /** The same for an answer that was given before the entry was saved. */
  hashOf(hash: string): string { return this.became?.prepared === hash ? this.became.saved : hash; }
  /** Why nothing can be written although it can be read, or null. */
  get warning(): string | null { return this.chain.isOutdated ? OUTDATED : this.current.stuck; }
  get isOutdated(): boolean { return this.chain.isOutdated; }

  /** The same project with another board, only for looking. */
  withState(state: BoardState): Project { return Object.assign(Object.create(this) as Project, { current: state }); }
  /** The board after this entry. */
  stateAt(seq: number): BoardState { return buildBoard(this.id, this.identity.owner, this.steps.slice(0, seq)); }

  /** Called for every checked entry that arrives, own ones and those of other programs with this copy included. */
  onEntry(listener: (entry: Entry) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** Reads and checks everything new. */
  sync(): Promise<void> {
    return this.inOrder(async () => { await this.fetchNew(); });
  }

  /** Takes over the history the owner has decided for, if this copy has another one. Needs check access only. */
  adopt(): Promise<void> {
    return this.inOrder(async () => { await this.follows(); });
  }

  private async follows(): Promise<boolean> {
    const explained = await this.past.explain(this.chain);
    if (explained === null) return false;
    const { kept, server } = explained;
    // Before anything is given up or removed
    const common = kept ?? this.chain.entries.length;
    const stepAt = (seq: number): Step | undefined => (seq > common ? undefined : this.steps[seq - 1]);
    const surplus = this.chain.entries.slice(common);
    this.checkRemovals(server, server.entries.slice(common), stepAt, surplus);
    this.installing(() => {
      if (kept !== null) {
        this.past.awaitDecision(server);
        this.past.putAside(kept, this.chain.head);
      }
      // Also with check access only, which loads nothing
      this.removeGone(server, stepAt, surplus);
      this.projectKeys.clear();
      this.readCopy();
    });
    return kept !== null;
  }

  /** Keeps the project up to date with the events of the server. */
  follow(onProblem: (error: unknown) => void): () => void {
    return this.api.follow(this.id, (stored) => {
      this.inOrder(async () => {
        if (stored !== undefined && stored.entry.seq <= this.chain.head.seq) return;
        // A new list of members can wrap the key again, and only an answer to a request has that
        const isNext = stored?.entry.seq === this.chain.head.seq + 1 && stored.entry.epoch === this.chain.access.epoch && stored.entry.admin?.access === undefined;
        if (!isNext || stored.blocks.includes(null)) { await this.fetchNew(); return; }
        const { chain, added: [entry] } = this.check(this.chain, [stored]);
        let whole: StoredEntry;
        try {
          whole = this.whole(entry as Entry, stored);
        } catch (error) {
          this.past.named(chain.head);
          throw error;
        }
        try {
          this.take(chain, [whole]);
        } catch (error) {
          if (!(error instanceof OtherCopyError)) throw error;
          await this.fetchNew();
        }
      }).catch(onProblem);
    }, () => { this.sync().catch(onProblem); });
  }

  /** HTML or an image from the local copy. */
  content(ref: FileRef): Buffer {
    this.requireKnownRules();
    const staged = this.staged.get(ref.blocks[0] ?? '');
    if (staged !== undefined) return Buffer.from(staged);
    const entry = this.chain.entries[ref.seq - 1];
    const key = this.projectKeys.get(ref.epoch);
    const blocks = entry === undefined ? [] : this.store.blocks(this.id, { entry });
    const dataOf = (id: string): Buffer | null => blocks[entry?.blocks.findIndex((block) => block.id === id) ?? -1] ?? null;
    const content = key === undefined ? null : openFile(ref, dataOf, { projectId: this.id, epoch: ref.epoch }, key);
    if (content !== null) return content;
    const damaged = ref.blocks.filter((id) => dataOf(id) === null && !this.chain.isExplained(id));
    if (key === undefined || damaged.length === 0) {
      if (ref.blocks.some((id) => this.chain.access.lost.has(id))) this.wantedAgain.set(ref.blocks[0] as string, ref.seq);
      throw new E2eError(LOST);
    }
    for (const id of damaged) this.absent.add(id);
    throw new Error('This content is damaged in the local copy. It is loaded again with the next change or request');
  }

  // ---- Changes ----

  /** With `takeover`, the project copies a readable one and only the takeover can write until it is released. */
  async create(name: string, description: string, columns: readonly ColumnUpdate[], members: readonly Member[], takeover?: TakeoverStart, operationId?: string): Promise<void> {
    await this.writeOnce((draft) => {
      const key = newKey();
      const content = { ...startOf(name, description, columns), ...(takeover === undefined ? {} : { [ORIGIN]: takeover.origin }) };
      const access = this.accessFor(draft, members, new Map([[1, key]]), []);
      return {
        ...draft, key, changes: [{ head: { kind: 'project.create', objectId: this.id }, content }],
        admin: { card: signCard(this.id, this.identity.keys), access, ...(takeover === undefined ? {} : { takeover: { step: 'start', source: takeover.source } }) },
        ...(takeover === undefined ? {} : { count: takeover.count ?? TAKEOVER_BLOCKS }),
      };
    }, operationId, 'owner');
  }

  /**
   * Things the owner copies from elsewhere. Whatever is there already is left out, so repeating it
   * or running it twice at once adds nothing. `count`: the entry belongs to a takeover, and has so many blocks.
   */
  addTakenOver(items: readonly (TakeoverItem & { readonly order?: number })[], count?: number): Promise<void> {
    return this.write((draft) => {
      const { tickets, takeover } = this.current;
      const isTakeover = count !== undefined;
      if (isTakeover && takeover?.status !== 'running') throw new BoardRuleError('takeover_running', 'This takeover has already ended');
      const changes = this.notTaken(items).map(({ kind, objectId, parentId, texts, values = {}, file, order }): PackedChange => {
        const draftId = values['draft'];
        const version = isTakeover || kind !== 'draft.screenshot' ? undefined : tickets.get(parentId as string)?.drafts.find(({ id }) => id === draftId)?.versions[0];
        return {
          head: { kind, objectId, ...(parentId === undefined ? {} : { parentId }), ...(version === undefined ? {} : { refers: { seq: version.seq, hash: version.hash } }) },
          // A deletion has no content, so it cannot have a place either
          ...(kind === 'ticket.delete' || (texts === undefined && !isTakeover) ? {} : { content: { ...texts, ...values, ...(isTakeover ? { order: order ?? 0 } : {}) } }), ...(file === undefined ? {} : { file }),
        };
      });
      return { ...draft, changes, ...(count === undefined || changes.length === 0 ? {} : { count }) };
    }, 'owner');
  }

  /** What is not in this project yet. */
  notTaken<T extends Pick<TakeoverItem, 'kind' | 'objectId'>>(items: readonly T[]): T[] {
    const { usedIds, tickets, pending } = this.current;
    const known = new Set(pending.map(({ kind, objectId }) => `${kind}/${objectId}`));
    return items.filter(({ kind, objectId }) => !known.has(`${kind}/${objectId}`) && (kind === 'ticket.delete' ? (tickets.get(objectId)?.deleted ?? null) === null : !usedIds.has(objectId)));
  }

  /** Nothing else may have been added since `head`. The same for rejecting, or something would be hidden that nobody has compared. */
  releaseTakeover(head: ChainHead): Promise<void> { return this.endTakeover('release', head); }
  rejectTakeover(head: ChainHead): Promise<void> { return this.endTakeover('reject', head); }

  private endTakeover(step: 'release' | 'reject', head: ChainHead): Promise<void> {
    return this.write((draft) => {
      if (this.current.takeover?.status !== 'running') return draft;
      if (head.hash !== this.chain.head.hash) throw new BoardRuleError('changed', 'The new project was changed since the comparison. Continue the takeover to compare again');
      return { ...draft, admin: { takeover: { step } } };
    }, 'owner');
  }

  /**
   * Deletes the readable project of the takeover for good. The entry is added once, also when this is repeated.
   * `head` is what the owner has compared: whatever came later could have removed the other copy.
   * `saved` is the project with everything else, as it was checked.
   */
  async deleteSource(adminKey: string, head: ChainHead, saved?: { readonly id: string; readonly head: ChainHead }): Promise<boolean> {
    const source = this.current.takeover?.source as string;
    let wiped: boolean | undefined;
    const remove = async (body: { submission?: unknown; head?: string }): Promise<ChainHead> => {
      const answer = await this.api.call<{ wiped: boolean; head: ChainHead }>('DELETE', route`/takeovers/${source}`, { project_id: this.id, ...(saved === undefined ? {} : { saved: { id: saved.id, head: saved.head.hash } }), ...body }, { 'X-Admin-Key': adminKey });
      ({ wiped } = answer);
      return answer.head;
    };
    let decided: ChainHead | undefined;
    await this.write((draft) => {
      if (head.hash !== this.chain.head.hash) throw new BoardRuleError('changed', 'The new project was changed since the comparison. Nothing was deleted');
      if (this.current.takeover?.sourceDeleted === true) decided = head;
      return decided !== undefined ? draft : { ...draft, admin: { takeover: { step: 'delete-source', source } } };
    }, 'owner', (submission) => remove({ submission }));
    if (wiped === undefined) {
      // Decided earlier: only what is left, or what a backup has brought back. Or the answer was lost: then it is about the state with that entry
      await remove({ head: (decided ?? this.chain.states.find((state) => state.takeover?.sourceDeleted === true)?.head ?? head).hash });
    }
    return wiped === true;
  }

  /** `check` sees the newest state, also when somebody else was faster, and throws to refuse. The same in the next methods, see expected.ts. */
  updateProject(update: { name?: string | undefined; description?: string | undefined; columns?: readonly ColumnUpdate[] | undefined }, check?: (fields: readonly string[]) => void): Promise<void> {
    return this.write((draft) => {
      if (update.name?.trim() === '') throw new BoardRuleError('invalid', 'A project needs a name');
      const content: Record<string, unknown> = {};
      const set = (field: string, text: string | undefined): void => { if (text !== undefined && text !== (this.current.texts[field] ?? '')) content[field] = text; };
      set('name', update.name);
      set('description', update.description);
      for (const column of update.columns ?? []) {
        set(titleField(column.id), column.title);
        // Left out, it stays
        set(instructionField(column.id), instructionOf(column));
      }
      const columns = update.columns?.map((column) => column.id);
      if (columns !== undefined && JSON.stringify(columns) !== JSON.stringify(this.current.columns)) content['columns'] = columns;
      // Whatever a column says goes with it
      const gone = columns === undefined ? [] : this.current.columns.filter((id) => !columns.includes(id)).flatMap((id) => [titleField(id), instructionField(id)]);
      check?.([...Object.keys(content), ...gone]);
      this.add(draft, 'project.update', this.id, content);
      return draft;
    });
  }

  /**
   * `members` was made from the list as it is now. If another computer has changed that, somebody it has removed would be back.
   * `gone` are agents that are not back since a restore and shall not come back.
   */
  setMembers(members: readonly Member[], gone: readonly string[] = []): Promise<void> {
    const known = this.current.members;
    const versionOf = (list: readonly Member[]): string => JSON.stringify(list.map(({ agentId, name, keys, computer }) => [agentId, name, keyId(keys), computer]));
    return this.write((draft) => {
      if (versionOf(this.current.members) !== versionOf(known)) throw new BoardRuleError('changed', 'The members of this project were changed in the meantime. Look at them again');
      return this.replaceMembers(draft, members, known.some((old) => !members.some((member) => keyId(member.keys) === keyId(old.keys))), gone);
    }, 'owner');
  }

  /** For a change that fits any list, such as one member more or less. `null` if there is nothing to do. */
  async changeMembers(change: (members: readonly Member[]) => readonly Member[] | null, gone: readonly string[] = []): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      const members = change(this.current.members);
      if (members === null) return;
      try {
        await this.setMembers(members, gone);
        return;
      } catch (error) {
        // Another computer of the owner may be changing them right now. Its change stays
        if (!(error instanceof BoardRuleError) || error.code !== 'changed' || attempt === 5) throw error;
      }
    }
  }

  /**
   * The new keys of the owner take over from here on. Only members whose key the
   * owner has compared stay. `head` is the end of the chain the owner has seen,
   * `lostEpochs` are the project keys that are gone everywhere. `seen`: see `recovered`.
   */
  changeOwner(confirmed: ReadonlySet<string>, head: ChainHead, lostEpochs: readonly number[] = [], seen?: Seen): Promise<void> {
    return this.write((draft) => {
      // An earlier attempt had arrived after all, or another computer was faster
      if (!this.isOutdated) return draft;
      if (head.hash !== this.chain.head.hash) throw new BoardRuleError('changed', 'The project was changed since you looked at it. Compare its members again');
      const card = signCard(this.id, this.identity.keys);
      if (this.current.purged) return { ...draft, admin: { owner: true, card } };
      const { computer } = this.identity;
      const own = computer === undefined ? [] : [memberOf(computer)];
      // Every computer has a new key now. The one in the list could be known to the thief
      const members = [...this.current.members.filter((member) => confirmed.has(keyId(member.keys)) && member.computer !== true), ...own];
      const next = this.replaceMembers(this.withHeld(draft, seen), members, true, []);
      const access = next.admin?.access as NonNullable<Admin['access']>;
      if (lostEpochs.length === 0) return { ...next, admin: { owner: true, card, access } };
      const away = new Set([...this.current.away].filter((id) => !access.removed.includes(id)));
      const board = this.recovered(seen);
      return {
        ...next, changes: stateChanges(requireAll(repaired(board, members, away, draft.author), seen)),
        admin: { owner: true, card, access, lostEpochs, remove: { blocks: this.unreadableBlocks(lostEpochs, seen), rejected: this.rejectedIn(board) } },
      };
    }, 'new owner');
  }

  /** Ends a restore, see `restore.ts`: the owner writes down the whole board as it was shown. `seen`: see `recovered`. */
  close({ number, set, dropped, missing, lostEpochs, members, purge }: Ending, head: ChainHead, seen?: Seen): Promise<void> {
    return this.write((draft) => {
      if (head.hash !== this.chain.head.hash) throw new BoardRuleError('changed', 'The project was changed since you looked at it. Look at it again');
      const close = { number, set, dropped, lost: [] };
      if (this.current.purged) return { ...draft, admin: { close } };
      const next = this.replaceMembers(this.withHeld(draft, seen), members, true, [], true);
      const access = next.admin?.access as NonNullable<Admin['access']>;
      const epochs = lostEpochs.length === 0 ? {} : { lostEpochs };
      if (purge.project) {
        const { seq, hash } = this.current.deleted ?? head;
        return { ...next, admin: { close, access, ...epochs, project: { step: 'purge', refers: { seq, hash } } } };
      }
      const blocks = new Set([...this.unreadableBlocks(lostEpochs, seen), ...purge.blocks, ...[...purge.tickets].flatMap((id) => this.blocksOfTicket(id))].filter((id) => !this.current.removed.has(id)));
      const isRunning = this.current.takeover?.status === 'running';
      // What is written down can contain more than the board so far, so its verdict counts
      const board = isRunning ? this.current : this.recovered(seen);
      const rejected = this.rejectedIn(board);
      const removal = blocks.size === 0 && rejected.length === 0 ? {} : { remove: { blocks: [...blocks], rejected } };
      // Also what the change to new owner keys has removed or given up just before
      const lost = missing.filter((id) => !blocks.has(id) && !this.current.removed.has(id) && !this.current.lost.has(id));
      const admin = { close: { ...close, lost }, access, ...epochs, ...removal };
      if (isRunning) return { ...next, admin };
      const away = new Set([...this.current.away, ...this.current.members.map(({ agentId }) => agentId)]);
      return { ...next, admin, changes: stateChanges(requireAll(repaired(board, members, away, draft.author, purge.tickets), seen, purge.tickets)) };
    }, 'owner');
  }

  /** Entries since the last border that do not count. Named, so that every copy keeps saying so. */
  private rejectedIn({ refused }: BoardState): number[] { return [...refused.keys()].filter((seq) => seq > this.current.border).sort((a, b) => a - b); }

  /**
   * The board with everything that can still be read, also where it needs something that is gone.
   * `seen` is what the owner has looked at: this copy can have fewer blocks and keys.
   */
  private recovered(seen?: Seen): BoardState {
    const { removed } = this.current;
    const steps = seen === undefined ? this.steps : this.chain.steps((entry, hash) => {
      const known = seen.entries.get(hash)?.blocks;
      return this.store.blocks(this.id, { entry, hash }).map((data, index) => data ?? (removed.has(entry.blocks[index]?.id as string) ? null : known?.[index] ?? null));
    }, this.keysWith(seen));
    return buildBoard(this.id, this.identity.owner, steps, recovering(removed));
  }

  /** Those that are wrapped again replace the ones of this copy, which can be wrong. */
  private keysWith(seen: Seen, isWithAll = true): Map<number, Uint8Array> {
    return new Map([...isWithAll ? seen.keys : [], ...this.projectKeys, ...[...seen.keys].filter(([epoch]) => seen.held.has(epoch))]);
  }

  /** The server has lost the keys the owner had there, so what was signed about them does not help anybody any more. */
  private withHeld(draft: Draft, seen?: Seen): Draft {
    return { ...draft, held: new Map([...seen?.held ?? []].map((epoch) => [epoch, seen?.keys.get(epoch) as Uint8Array])) };
  }

  /** `isKeeping`: whoever is missing in the list is only not back yet. */
  private replaceMembers(draft: Draft, members: readonly Member[], isNewEpoch: boolean, gone: readonly string[], isKeeping = false): Draft {
    const keys = new Map([...this.projectKeys, ...draft.held ?? []]);
    const next = { ...draft, ...(isNewEpoch ? { epoch: this.current.epoch + 1, key: newKey() } : {}) };
    if (next.key !== undefined) keys.set(next.epoch, next.key);
    const isListed = (id: string): boolean => members.some(({ agentId }) => agentId === id);
    const former = isKeeping ? [] : this.current.members.map(({ agentId }) => agentId);
    const removed = [...new Set([...former, ...gone.filter((id) => this.current.away.has(id))])].filter((id) => !isListed(id));
    return { ...next, admin: { access: this.accessFor(next, members, keys, removed) } };
  }

  private accessFor(draft: Draft, members: readonly Member[], keys: ReadonlyMap<number, Uint8Array>, removed: readonly string[]): NonNullable<Admin['access']> {
    const known = this.current.wrappedKeys;
    for (const recipient of [this.identity.owner, ...members.map((member) => member.keys)]) {
      for (const [epoch, key] of keys) {
        // The current key for everyone, older ones only for whoever does not have them yet
        if (epoch === draft.epoch || draft.held?.has(epoch) === true || !known.has(`${String(epoch)}/${keyId(recipient)}`)) draft.keys.push(wrapProjectKey(key, this.id, epoch, recipient));
      }
    }
    return { members, removed, keys: Object.fromEntries(draft.keys.map((key) => [`${String(key.epoch)}/${key.recipient}`, wrappedKeyHash(key)])) };
  }

  async createTicket(input: NewTicket): Promise<string> {
    const id = randomUUID();
    await this.write((draft) => {
      this.add(draft, 'ticket.create', id, { column: boundsOf(this.current).first, ...contentOf(input) });
      return draft;
    });
    return id;
  }

  updateTicket(id: string, update: TicketUpdate, check?: (ticket: BoardTicket, changes: TicketUpdate) => void): Promise<void> {
    return this.write((draft) => {
      const ticket = this.requireTicket(id);
      const before = (field: string): unknown => (TEXTS.includes(field) ? ticket.texts[field] ?? '' : ticket[field as keyof BoardTicket]);
      const isLost = (field: string): boolean => ticket.texts[field] === null;
      const changed = Object.fromEntries(Object.entries(contentOf(update)).filter(([field, value]) => isLost(field) || JSON.stringify(value) !== JSON.stringify(before(field))));
      check?.(ticket, changed);
      this.add(draft, 'ticket.update', ticket.id, changed);
      return draft;
    });
  }

  async addComment(ticketId: string, body: string, check?: (ticket: BoardTicket) => void): Promise<string> {
    const id = randomUUID();
    if (body.trim() === '') throw new BoardRuleError('invalid', 'A comment needs a text');
    await this.write((draft) => {
      const ticket = this.requireTicket(ticketId);
      check?.(ticket);
      this.add(draft, 'comment.create', id, { body: body.trim() }, ticket.id);
      return draft;
    });
    return id;
  }

  deleteTicket(id: string, check?: (ticket: BoardTicket) => void): Promise<void> {
    return this.write((draft) => {
      const ticket = this.requireTicket(id);
      check?.(ticket);
      return { ...draft, changes: [{ head: { kind: 'ticket.delete', objectId: ticket.id } }] };
    });
  }
  restoreTicket(id: string): Promise<void> { return this.write((draft) => ({ ...draft, changes: [{ head: { kind: 'ticket.restore', objectId: id } }] }), 'owner'); }
  delete(check?: () => void): Promise<void> {
    return this.write((draft) => {
      check?.();
      return { ...draft, admin: { project: { step: 'delete' } } };
    });
  }
  restore(): Promise<void> { return this.write((draft) => ({ ...draft, admin: { project: { step: 'restore' } } }), 'owner'); }

  /**
   * Only for the deletion the owner has seen: a restored and changed ticket survives. With it goes
   * the content of every entry that does not count: nobody could tell later why it did not.
   */
  purgeTicket(id: string, { seq, hash }: ChainHead): Promise<void> {
    return this.write(async (draft) => {
      const { refused, removed } = this.current;
      const ofRefused = [...refused.keys()].flatMap((number) => this.chain.entries[number - 1]?.blocks.map((block) => block.id) ?? []);
      const blocks = [...new Set([...this.blocksOfTicket(id), ...ofRefused, ...await this.blocksAside(id)])].filter((each) => !removed.has(each));
      return { ...draft, changes: [{ head: { kind: 'ticket.purge', objectId: id, refers: { seq, hash } } }], admin: { remove: { blocks, rejected: this.rejectedIn(this.current) } } };
    }, 'owner');
  }

  purge({ seq, hash }: ChainHead): Promise<void> {
    return this.write((draft) => ({ ...draft, admin: { project: { step: 'purge', refers: { seq, hash } } } }), 'owner');
  }

  /** Every block with content of this ticket, as long as the copy is complete. */
  private blocksOfTicket(id: string): string[] {
    return this.steps.flatMap(({ content }) => (content === 'gone' || !('changes' in content) ? []
      : content.changes.flatMap(({ head, blocks }) => (head['objectId'] === id || head['parentId'] === id ? blocks : []))));
  }

  /** The same in histories the owner has decided against. The server still has them, and their blocks. */
  private async blocksAside(id: string): Promise<string[]> {
    // What only this computer has could come back later
    if (this.past.aside().length > 0) await this.past.deliver(this.chain.head.hash);
    const { entries, keys } = await serverAside(this.api, this.id);
    // The server could name blocks of other tickets here. Those of this history are known already
    return this.past.blocksOfTicket(id, entries, keys, this.chain.access).filter((block) => this.chain.placeOf(block) === undefined);
  }

  /** Entries nobody can open any more: no one could tell later which of their blocks belong to a ticket that is deleted. */
  private unreadableBlocks(lostEpochs: readonly number[], seen?: Seen): string[] {
    // What only a key for former keys of the owner opens can be read as well
    const steps = seen === undefined || seen.held.size === 0 ? this.steps
      : this.chain.steps((entry, hash) => this.store.blocks(this.id, { entry, hash }), this.keysWith(seen, false));
    return steps.flatMap(({ entry, content }) => (content === 'gone' || lostEpochs.includes(entry.epoch) ? entry.blocks.map(({ id }) => id) : [])).filter((id) => !this.current.removed.has(id));
  }

  /**
   * For an id somebody has typed. A member can choose the ids of its tickets, so one could be
   * just the beginning of another: whoever shortens that one would get the wrong ticket.
   * A complete id always counts, or a longer one could make its ticket unreachable.
   */
  findTicket(id: string): BoardTicket {
    const ticket = this.requireTicket(id);
    const isBeginning = ticket.id.length < COMPLETE_ID && [...this.current.tickets.values()].some((other) => other !== ticket && other.deleted === null && other.id.startsWith(ticket.id));
    if (isBeginning) throw new BoardRuleError('invalid', `Several tickets begin with ${ticket.id}. Pass the whole id of the one you mean. If it is this short one, somebody has chosen its id on purpose: tell the person about it`);
    return ticket;
  }

  requireTicket(id: string): BoardTicket {
    this.requireKnownRules();
    const wanted = id.trim().replace(/^#/, '').toLowerCase();
    const exact = this.current.tickets.get(wanted);
    const hits = exact === undefined && wanted.length >= 8 ? [...this.current.tickets.values()].filter((other) => other.deleted === null && other.id.startsWith(wanted)) : [];
    const ticket = exact ?? (hits.length === 1 ? hits[0] : undefined);
    if (ticket?.deleted === null) return ticket;
    // Its tickets only appear with the release
    if (this.current.takeover?.status === 'running') throw takeoverRunning();
    throw new BoardRuleError('not_found', 'Ticket not found');
  }

  /** One change of a draft or process diagram, see `attachments.ts`. */
  changeAttachment(build: () => PackedChange, by: Writer = 'member'): Promise<void> {
    return this.write((draft) => { draft.changes.push(build()); return draft; }, by);
  }

  /** Nothing to say is no change. */
  private add(draft: Draft, kind: string, objectId: string, content: Readonly<Record<string, unknown>>, parentId?: string): void {
    if (Object.keys(content).length > 0) draft.changes.push({ head: { kind, objectId, ...(parentId === undefined ? {} : { parentId }) }, content });
  }

  /**
   * Several changes as one signed entry: all of them or none. `work` gets a view of
   * the project in which each step is already done. It runs again if somebody else was faster.
   * Returns the entry if this operation was carried out by an earlier call. Then `work` counts for nothing.
   */
  async together(work: (staged: Project) => Promise<void>, id: string = randomUUID()): Promise<Entry | undefined> {
    let staged: Project | undefined;
    let became: { prepared: string; saved: string } | undefined;
    try {
      const earlier = await this.writeOnce(async (draft) => {
        const base = this.current;
        const files = new Map<string, Uint8Array>();
        // Not signed: nobody else ever sees it
        const entry: Entry = { format: FORMAT, projectId: this.id, seq: base.head.seq + 1, prev: base.head.hash, epoch: base.epoch, time: Date.now(), operationId: 'together', author: keyId(draft.author.publicKeys), blocks: [], sig: { ed25519: '', mldsa65: '' } };
        const head = { seq: entry.seq, hash: entryHash(entry) };
        const view = Object.assign(Object.create(this) as Project, {
          current: base, staged: files, sync: () => Promise.resolve(),
          write: async (build: Build, by: Writer = 'member'): Promise<void> => {
            // One entry has one author
            if (by !== 'member') throw new BoardRuleError('forbidden', 'This needs the owner key, so it cannot be combined with other changes');
            const step = await build({ author: draft.author, changes: [], epoch: base.epoch, keys: [] });
            if (step.changes.length === 0 && step.admin === undefined) return;
            // The server has to see it, so nothing else can be in the same entry
            if (draft.admin !== undefined || (step.admin !== undefined && draft.changes.length > 0)) throw new BoardRuleError('invalid', 'Deleting a project cannot be combined with other changes of it. Delete it in a call of its own');
            if (step.admin !== undefined) {
              draft.admin = step.admin;
              Object.assign(view, { current: { ...base, deleted: { ...head, time: entry.time, author: entry.author } }, prepared: 1 });
              return;
            }
            const changes = [...draft.changes, ...step.changes];
            changes.forEach(({ file }, index) => { if (file !== undefined) files.set(stagedName(index), file); });
            // Everything so far as the one entry it is going to be, so that the step fails that breaks a rule
            const current = this.judged(() => applyEntry(base, { ...base, head }, { entry, content: { changes: openedOf(changes) } }, true));
            Object.assign(view, { current, prepared: changes.length });
            draft.changes = changes;
          },
        });
        staged = view;
        await work(view);
        became = { prepared: head.hash, saved: '' };
        return { ...draft, time: entry.time };
      }, id);
      const saved = this.chain.entries.find((entry) => entry.operationId === id);
      became = earlier !== undefined || saved === undefined || became === undefined ? undefined : { ...became, saved: entryHash(saved) };
      return earlier;
    } finally {
      // Previews keep the view: from now on it shows the real project
      for (const own of Object.keys(staged ?? {})) Reflect.deleteProperty(staged as Project, own);
      if (staged !== undefined) Object.assign(staged, { became });
    }
  }

  private async write(build: Build, by: Writer = 'member', deliver?: (body: unknown) => Promise<ChainHead>): Promise<void> {
    await this.writeOnce(build, undefined, by, deliver);
  }

  /** What the rules refuse is the same for whoever asks, inside or outside of the blocks. */
  private judged<T>(work: () => T): T {
    try {
      return work();
    } catch (error) {
      throw error instanceof AccessError ? new BoardRuleError(error.code, error.message) : error;
    }
  }

  /**
   * Signs a change on top of the newest state. Somebody else being faster just means
   * building it again. Returns the entry of an earlier call with the same operation id.
   */
  private writeOnce(build: Build, operationId: string = randomUUID(), by: Writer = 'member', deliver?: (body: unknown) => Promise<ChainHead>): Promise<Entry | undefined> {
    return this.inOrder(async () => {
      const { keys: own, computer, agentId } = this.identity;
      const authors = [own, ...(computer === undefined ? [] : [computer.keys])].map(({ publicKeys }) => keyId(publicKeys));
      // Also with the key from before a new pairing
      const isOwn = (author: string): boolean => authors.includes(author) || (agentId !== null && this.current.authors.get(author)?.agentId === agentId);
      const done = (): Entry | undefined => this.chain.entries.find((entry) => entry.operationId === operationId && isOwn(entry.author));
      const counted = (entry: Entry): Entry => {
        const reason = this.current.refused.get(entry.seq);
        if (reason !== undefined) throw new BoardRuleError('invalid', `Nothing was changed: this call had arrived earlier, but it does not count. ${reason}`);
        // The owner has written the board down since. Whether the change is part of it, nobody can say
        if (entry.seq < this.current.since) throw new UncertainError(new Error('a backup was restored after this call, and it is not certain that its change is still there'));
        return entry;
      };
      for (let attempt = 1; ; attempt++) {
        const isNew = this.chain.head.seq === 0;
        const isOther = (!isNew || attempt > 1) && await this.fetchNew();
        const earlier = done();
        if (earlier !== undefined) return counted(earlier);
        // The change was meant for another state
        if (isOther) throw new BoardRuleError('changed', RESTORED);
        // The owner can still delete, and write the board down again. With newer rules everybody can do what has no content
        if (this.warning !== null && by !== 'new owner' && (this.isOutdated || (by !== 'owner' && !this.isNewer))) throw new BoardRuleError('forbidden', this.warning);
        // The owner could, but then the copy would not be complete any more and could not be released
        if (by === 'member' && this.current.takeover?.status === 'running') throw takeoverRunning();
        const author = by === 'member' ? this.writer() : this.identity.keys;
        const draft = await build({ author, changes: [], epoch: this.current.epoch, keys: [] });
        if (draft.changes.length === 0 && draft.admin === undefined) return undefined;
        if (draft.changes.length > 0) this.requireKnownRules();
        const key = draft.key ?? this.projectKeys.get(draft.epoch);
        if (key === undefined && draft.changes.length > 0) throw new E2eError('The project key is missing');
        checkSize(draft.changes, by === 'member', isState(draft.admin));
        const blocks = draft.changes.length === 0 ? [] : pack(draft.changes, { projectId: this.id, epoch: draft.epoch }, key as Uint8Array, draft.count);
        const entry = signEntry(this.chain.head, {
          projectId: this.id, epoch: draft.epoch, time: draft.time ?? Date.now(), operationId, blocks: blocks.map(({ id, data }) => ({ id, hash: blockHash(data) })), ...(draft.admin === undefined ? {} : { admin: draft.admin }),
        }, author);
        const stored = { entry, blocks: blocks.map(({ data }) => data) };
        // The same rules as everyone else, so that a refusal has a clear reason and nothing is sent that would not count
        const chain = this.judged(() => {
          const next = this.chain.with([entry]);
          applyEntry(this.current, next.access, openEntry(stored, key), true);
          return next;
        });
        // Loading and building can have taken long, and up to here nothing was saved
        requireAgent();
        if (attempt > 1 && !hasTimeLeft()) throw new BoardRuleError('changed', TOO_LATE);
        let problem: unknown = new TamperError('it confirms a change that is not in the project');
        try {
          const body = { ...stored, keys: draft.keys };
          const head = await this.send(() => deliver?.(body) ?? this.api.call('POST', isNew ? '/projects' : route`/projects/${this.id}/entries`, body));
          if (head.hash === entryHash(entry)) {
            this.take(chain, [stored], draft.keys, draft.key === undefined ? new Map() : new Map([...draft.held ?? [], [draft.epoch, draft.key]]));
            return undefined;
          }
        } catch (error) {
          if (error instanceof ServerError && error.code === 'version_conflict' && attempt < 8) {
            if (hasTimeLeft()) continue;
            problem = new BoardRuleError('changed', TOO_LATE);
          } else problem = error;
        }
        const refusal = problem instanceof ServerError && problem.code === 'owner_changed' ? unconfirmed(this.identity.role) : isRefusal(problem) ? problem : undefined;
        // The answer was lost, a refusal, or about an earlier call. Only the project itself tells whether the entry has arrived
        try { await this.fetchNew(); } catch (second) {
          // It says that there is no such project
          if (isNew && refusal !== undefined && second instanceof ServerError && second.status === 404) throw refusal;
          throw new UncertainError(second instanceof TamperError || second instanceof OwnerChangedError ? second : problem);
        }
        const arrived = done();
        if (arrived !== undefined) return entryHash(arrived) === entryHash(entry) ? undefined : counted(arrived);
        throw refusal ?? new UncertainError(problem);
      }
    });
  }

  /** The computer of the owner once it is a member. Before that, and for agents, the only key there is. */
  private writer(): KeyPair {
    const { computer, keys } = this.identity;
    if (computer === undefined) return keys;
    const id = keyId(computer.keys.publicKeys);
    if (this.current.members.some((member) => keyId(member.keys) === id)) return computer.keys;
    if (this.current.authors.has(id)) throw new BoardRuleError('forbidden', 'This computer was removed from the project. If it is yours and safe, add it again under "Owner keys and computers"');
    return keys;
  }

  /** Repeats after a lost connection. The operation id makes sure it is executed once. */
  private async send(request: () => Promise<ChainHead>): Promise<ChainHead> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await request();
      } catch (error) {
        // A refusal says nothing about an earlier attempt without an answer, unless the server looked for it first
        const isCertain = error instanceof ServerError && (attempt === 1 || error.code === 'version_conflict');
        if (isCertain) throw error;
        if (error instanceof ServerError) throw new Error(told(error), { cause: error });
        if (!await isWorthAnotherAttempt(attempt)) throw error;
      }
    }
  }

  // ---- Checking what the server sends ----

  /** Returns whether the owner has decided for another history, and this copy follows now. */
  private async fetchNew(): Promise<boolean> {
    const { seq, hash } = this.chain.head;
    for (let attempt = 1; ; attempt++) {
      if (this.isStale) this.readAgain();
      try {
        const isOther = await this.loadOrFollow();
        return isOther || (seq > 0 && this.chain.states[seq - 1]?.head.hash !== hash);
      } catch (error) {
        if (!(error instanceof OtherCopyError) || attempt === 10) throw error;
        // Two programs that write all the time would otherwise meet again and again
        await new Promise((resolve) => { setTimeout(resolve, Math.random() * 20 * attempt); });
        // What the other program has saved is checked like any copy, and the server has to go on from there
        this.isStale = true;
      }
    }
  }

  private async loadOrFollow(): Promise<boolean> {
    try {
      await this.load();
      return false;
    } catch (error) {
      if (!(error instanceof TamperError) || error instanceof RemovedHeadError || !await this.follows()) throw error;
      await this.load();
      return true;
    }
  }

  /** Takes over everything new or nothing: a gap must not get into the local copy. */
  private async load(): Promise<void> {
    const { head } = this.chain;
    // Damaged, or deleted here by an order that no longer counts: the content has to come again
    const isIncomplete = !this.isTolerant && [...this.absent].some((id) => !this.chain.isExplained(id));
    let { chain } = this;
    let last: ChainHead = isIncomplete ? { seq: 0, hash: '' } : head;
    const again: StoredEntry[] = [];
    const added: StoredEntry[] = [];
    const keys: WrappedKey[] = [];
    const expected = this.past.expected();
    for (;;) {
      const answer = await this.api.call<{ entries: unknown[]; keys: WrappedKey[]; head: ChainHead }>('GET', route`/projects/${this.id}/entries?after=${last.seq}`);
      if (answer.head.seq < head.seq || (answer.head.seq === head.seq && answer.head.hash !== head.hash)) {
        throw new TamperError(`it no longer has the last known entry ${String(head.seq)} of this project`);
      }
      const { seq: from } = last;
      const known = answer.entries.slice(0, Math.max(0, head.seq - from));
      const entries = known.map((given, index) => this.known(given, from + index + 1));
      const more = answer.entries.slice(known.length);
      const checked = this.check(chain, more);
      ({ chain } = checked);
      const seq = last.seq + answer.entries.length;
      last = { seq, hash: chain.states[seq - 1]?.head.hash ?? '' };
      // If the rest never arrives, is damaged or cannot be saved, it is still known that there was more. Not before
      // the entries were checked: they could belong to another history, which the owner may still give up
      if (answer.head.seq > head.seq) this.past.named(answer.head);
      again.push(...entries.map((entry, index) => this.whole(entry, known[index])));
      added.push(...checked.added.map((entry, index) => this.whole(entry, more[index])));
      keys.push(...answer.keys);
      if (last.seq === answer.head.seq && last.hash === answer.head.hash) break;
      if (answer.entries.length === 0 || last.seq >= answer.head.seq) throw new TamperError('it holds back entries');
    }
    const named = this.past.checkNamed(chain, expected);
    this.take(chain, added, keys, new Map(), again);
    this.past.settleNamed(named);
    await this.askForLost();
  }

  /** Another computer may have brought back what was given up. Asked once for each file somebody wanted to see. */
  private async askForLost(): Promise<void> {
    const due = [...this.wantedAgain].filter(([file]) => !this.askedFor.has(file));
    for (const seq of new Set(due.map(([, each]) => each))) {
      for (const [file, each] of due) if (each === seq) this.askedFor.add(file);
      const { entries: [given] } = await this.api.call<{ entries: unknown[] }>('GET', route`/projects/${this.id}/entries?after=${seq - 1}`);
      if (given === undefined) continue;
      const { entry, blocks } = this.whole(this.known(given, seq), given);
      // It can have been removed for good since
      const { removed } = this.chain.access;
      this.installing(() => {
        this.store.fillBlocks(this.id, [{ entry, blocks: blocks.map((data, index) => (removed.has(entry.blocks[index]?.id as string) ? null : data)) }]);
        this.rebuild();
      });
    }
    this.wantedAgain.clear();
  }

  /** An entry this copy already has, sent once more with its blocks. */
  private known(given: unknown, seq: number): Entry {
    try {
      const entry = entryIn(given);
      if (entryHash(entry) !== this.chain.states[seq - 1]?.head.hash) throw new E2eError('It is not the known one');
      return entry;
    } catch (error) {
      throw new TamperError(`entry ${String(seq)} is not valid. ${(error as Error).message}`, { cause: error });
    }
  }

  /** A checked entry with its blocks. They may be missing here, because their deletion can follow later. */
  private whole(entry: Entry, given: unknown): StoredEntry {
    try {
      return withBlocks(entry, given);
    } catch (error) {
      throw new TamperError(`entry ${String(entry.seq)} is not valid. ${(error as Error).message}`, { cause: error });
    }
  }

  /** Only the signed entries: they say what there has to be, also if their blocks are damaged. */
  private check(chain: Chain, given: readonly unknown[]): { chain: Chain; added: Entry[] } {
    const refuse = (seq: unknown, error: unknown): never => {
      if (error instanceof OwnerChangedError) throw unconfirmed(this.identity.role);
      // Not checked yet, so it can be any text
      throw new TamperError(`${Number.isSafeInteger(seq) ? `entry ${String(seq)}` : 'an entry'} is not valid. ${(error as Error).message}`, { cause: error });
    };
    const added: Entry[] = [];
    let broken: { readonly seq: unknown; readonly error: unknown } | undefined;
    for (const each of given) {
      try {
        added.push(entryIn(each));
      } catch (error) {
        broken = { seq: (each as { entry?: { seq?: unknown } } | null)?.entry?.seq, error };
        break;
      }
    }
    const { chain: next, problem } = chain.extended(added);
    const wrong = problem === undefined ? broken : { seq: problem.entry.seq, error: problem.error };
    if (wrong === undefined) return { chain: next, added };
    // Up to there it is signed, so it has to come again
    if (next.head.seq > this.chain.head.seq) this.past.named(next.head);
    return refuse(wrong.seq, wrong.error);
  }

  /** Takes over checked entries: on disk, then in memory. `again` fills what was missing in known ones. */
  private take(chain: Chain, added: readonly StoredEntry[], keys: readonly WrappedKey[] = [], fresh: ReadonlyMap<number, Uint8Array> = new Map(), again: readonly StoredEntry[] = []): void {
    const absent = new Set(again.length > 0 ? [] : this.absent);
    for (const { entry, blocks } of [...again, ...added]) blocks.forEach((data, index) => { if (data === null) absent.add(entry.blocks[index]?.id as string); });
    const missing = this.isTolerant ? [] : [...absent].filter((id) => !chain.isExplained(id));
    if (missing.length > 0) throw new TamperError(`content is missing that nobody deleted for good, in entry ${[...new Set(missing.map((id) => String(chain.placeOf(id)?.seq)))].join(', ')}`);
    const opened = this.openKeys(chain.access, keys, fresh);
    const known = this.chain.entries.length;
    const blocksOf = new Map(added.map((stored) => [stored.entry, stored.blocks]));
    let opening: Step[] | undefined;
    const newSteps = (): Step[] => opening ??= chain.steps((entry) => blocksOf.get(entry) as readonly (Buffer | null)[], new Map([...this.projectKeys, ...opened]), known);
    const given = new Map(again.map((stored) => [stored.entry.seq, stored]));
    const stepAt = (seq: number): Step | undefined => {
      if (seq > known) return newSteps()[seq - known - 1];
      const [step, whole] = [this.steps[seq - 1], given.get(seq)];
      if (step?.content !== 'gone' || whole === undefined) return step;
      const here = this.store.blocks(this.id, { entry: step.entry });
      const blocks = whole.blocks.map((data, index) => data ?? here[index] ?? null);
      return { ...openEntry({ entry: step.entry, blocks }, opened.get(step.entry.epoch) ?? this.projectKeys.get(step.entry.epoch)), access: step.access };
    };
    this.checkRemovals(chain, added.map(({ entry }) => entry), stepAt);
    this.requireOwnKeys(chain.access, keys);
    const { border, purged } = this.chain.access;
    const isWider = opened.size > 0 && this.steps.some(({ content }) => content === 'gone' || !('changes' in content));
    // After each of these, every client calculates the board as a new one would
    const isDecision = added.some(({ entry: { admin } }) => admin?.remove !== undefined || admin?.close !== undefined || admin?.owner !== undefined);
    const isAgain = isDecision || again.length > 0 || isWider || chain.access.border !== border || chain.access.purged !== purged || chain.isOutdated !== this.chain.isOutdated;
    this.installing(() => {
      // The entries come last: they say that everything else is there
      if (again.length > 0) this.store.fillBlocks(this.id, again);
      this.past.addKeys(chain.access, keys);
      this.store.append(this.id, added, chain.head);
      this.chain = chain;
      this.absent = absent;
      for (const [epoch, key] of opened) this.projectKeys.set(epoch, key);
      if (isAgain) {
        this.removeGone(chain, stepAt);
        this.rebuild();
      } else {
        this.current = newSteps().reduce((state, step) => applyEntry(state, step.access, step), this.current);
        // Last, because nothing takes this back
        this.steps.push(...newSteps());
      }
    });
  }

  /** It is saved already. Whoever only looks at it must not make that a failure, or keep it from others. */
  private tell(listener: (entry: Entry) => void, entry: Entry): void {
    try {
      listener(entry);
    } catch (error) {
      console.error(`Entry ${String(entry.seq)} of project ${this.id} is saved, but could not be passed on. ${(error as Error).message}`);
    }
  }

  /**
   * An order may only remove content of an entry that counts: without its whole head, everything in it
   * would be gone for every new client. The server knows the first block of a head only. Once the owner
   * has written the board down again, that has removed the rest of such an entry as well, and refusing would never end.
   */
  private checkRemovals(chain: Chain, added: readonly Entry[], stepAt: StepAt, surplus: readonly Entry[] = []): void {
    const [named] = this.overreach(chain, added.filter(({ seq }) => seq > (chain.access.closing?.seq ?? 0)), stepAt, surplus);
    if (named !== undefined) throw new RemovedHeadError(`entry ${String(named.order)} removes more of entry ${String(named.entry)} than its content`);
  }

  /** What these orders name besides content, of entries whose whole head is still here. Also of those put aside, and of `surplus`, which is going to be. */
  private overreach({ access, placeOf }: Chain, orders: readonly Entry[], stepAt: StepAt, surplus: readonly Entry[]): { id: string; order: number; entry: number }[] {
    const isBeyond = (id: string, { content }: OpenedEntry): boolean => content !== 'gone' && 'changes' in content && !content.changes.some(({ blocks }) => blocks.includes(id));
    let others: Map<string, OpenedEntry[]> | undefined;
    const elsewhere = (): Map<string, OpenedEntry[]> => {
      if (others !== undefined) return others;
      others = new Map();
      const keys = openKeys(this.id, this.past.keys(), this.identity);
      for (const entry of [...this.past.aside(), ...surplus]) {
        const opened = openAny({ entry, blocks: this.store.blocks(this.id, { entry }) }, keys);
        for (const { id } of entry.blocks) others.set(id, [...others.get(id) ?? [], opened]);
      }
      return others;
    };
    return orders.flatMap(({ seq, admin }) => {
      // The board comes with these, so they may remove whole entries
      if (admin?.remove === undefined || admin.close !== undefined || admin.owner === true) return [];
      const rejected = new Set([...access.rejected, ...admin.remove.rejected]);
      return admin.remove.blocks.flatMap((id) => {
        const place = placeOf(id);
        if (place !== undefined) {
          const step = rejected.has(place.seq) ? undefined : stepAt(place.seq);
          return step !== undefined && isBeyond(id, step) ? [{ id, order: seq, entry: place.seq }] : [];
        }
        // Anybody can write an entry that lists foreign blocks, so one that has it as content is enough
        const found = elsewhere().get(id) ?? [];
        return found.length > 0 && found.every((opened) => isBeyond(id, opened)) ? [{ id, order: seq, entry: (found[0] as OpenedEntry).entry.seq }] : [];
      });
    });
  }

  /** The key can be known already and be wrapped again. Without that, nobody could open this copy after the next start. */
  private requireOwnKeys({ wrappedKeys, lostEpochs, purged }: AccessState, keys: readonly WrappedKey[]): void {
    if (purged || this.isTolerant) return;
    const before = this.chain.access.wrappedKeys;
    const own = [...wrappedKeys].flatMap(([place, hash]) => {
      const [epoch, recipient = ''] = place.split('/');
      return this.ownKeys.has(recipient) && !lostEpochs.has(Number(epoch)) ? [{ epoch, hash, isNew: before.get(place) !== hash }] : [];
    });
    const due = new Set(own.filter(({ isNew }) => isNew).map(({ epoch }) => epoch));
    if (due.size === 0) return;
    const here = new Set([...keys, ...this.past.keys()].map(wrappedKeyHash));
    // For the owner, one for a former key does as well: the server only sends those for the current one
    for (const { epoch, hash } of own) if (here.has(hash)) due.delete(epoch);
    if (due.size > 0) throw new TamperError('it holds back a project key');
  }

  /** Removes from the local copy what was deleted for good. Returns whether anything of it was still there. */
  private removeGone(chain = this.chain, stepAt: StepAt = (seq) => this.steps[seq - 1], surplus: readonly Entry[] = []): boolean {
    // Signed with a former key of the owner, it may be forged. It counts once the owner has confirmed the project.
    // The history of the server can have that already, although nothing of it was loaded: see `Past.serverChain`
    if (chain.isOutdated) return false;
    const { purged, removed, closing } = chain.access;
    if (purged) this.past.removeAll();
    if (purged || removed.size === 0) return purged;
    // What was put aside is in no board. An order `checkRemovals` lets pass must not take it all the same
    const spared = new Set(closing === null ? [] : this.overreach(chain, chain.entries.slice(0, closing.seq), stepAt, surplus).map(({ id }) => id).filter((id) => chain.placeOf(id) === undefined));
    return this.store.removeBlocks(this.id, [...this.chain.entries, ...this.past.aside()], (id) => removed.has(id) && !spared.has(id));
  }

  /** What was deleted for good with the earlier keys of the owner, and is still in the local copy. */
  heldBack(): string[] {
    if (!this.isOutdated) return [];
    const isHere = (id: string): boolean => !this.absent.has(id);
    return this.chain.entries.flatMap(({ seq, admin }) => {
      if (admin?.project?.step === 'purge') return this.chain.entries.some(({ blocks }) => blocks.some(({ id }) => isHere(id))) ? [this.id] : [];
      return admin?.remove?.blocks.some(isHere) === true ? this.changesIn(seq).filter(({ kind }) => kind === 'ticket.purge').map(({ objectId }) => objectId) : [];
    });
  }

  /** Whether the key opens nothing of this epoch: the owner may have signed the right one since, see `fittingKeys`. */
  private isUseless(epoch: number): boolean {
    let isTried = false;
    for (const { entry, content } of this.steps) {
      if (entry.epoch !== epoch || entry.blocks.length === 0 || content === 'gone') continue;
      if ('changes' in content) return false;
      isTried = true;
    }
    return isTried;
  }

  private unwrap(state: AccessState, keys: readonly WrappedKey[]): Map<number, Uint8Array> {
    const opened = new Map<number, Uint8Array>();
    for (const wrapped of currentFirst(keys, this.identity)) {
      const known = this.projectKeys.get(wrapped.epoch);
      if (opened.has(wrapped.epoch) || (known !== undefined && !this.isUseless(wrapped.epoch))) continue;
      const pair = this.ownKeys.get(wrapped.recipient);
      // Only kept, see `Past.addKeys`
      if (this.identity.role === 'agent' && pair === undefined && wrapped.recipient === keyId(state.owner)) continue;
      if (pair === undefined || state.wrappedKeys.get(`${String(wrapped.epoch)}/${wrapped.recipient}`) !== wrappedKeyHash(wrapped)) throw new TamperError('it sends a project key the owner did not sign');
      const key = unwrapProjectKey(wrapped, this.id, wrapped.epoch, pair);
      if (known === undefined || !Buffer.from(known).equals(key)) opened.set(wrapped.epoch, key);
    }
    return opened;
  }

  /** Blocks that are not here, and that nobody has given up or removed. Only with `isTolerant`. */
  get unexplained(): string[] { return [...this.absent].filter((id) => !this.chain.isExplained(id)); }

  /** Epochs whose key is for this client but did not arrive, and that nobody has given up. */
  unopened(state: AccessState = this.current): number[] {
    return [...state.wrappedKeys.keys()].flatMap((place) => {
      const [epoch, recipient = ''] = place.split('/');
      return this.ownKeys.has(recipient) && !state.lostEpochs.has(Number(epoch)) && !this.projectKeys.has(Number(epoch)) ? [Number(epoch)] : [];
    });
  }

  /** The keys the server sent, together with the known ones. All have to be there. `fresh` was made here. */
  private openKeys(state: AccessState, keys: readonly WrappedKey[], fresh: ReadonlyMap<number, Uint8Array>): Map<number, Uint8Array> {
    const opened = new Map([...fresh.size > 0 ? [] : this.unwrap(state, keys), ...fresh]);
    // Otherwise a server could make every entry unreadable and it would look like a loss
    const isMissing = this.unopened(state).some((epoch) => !opened.has(epoch));
    if (isMissing && !state.purged && !this.isTolerant) throw new TamperError('it holds back a project key');
    return opened;
  }

  private inOrder<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(() => {
      if (this.isStale) this.readAgain();
      return work();
    });
    this.queue = result.catch(() => undefined);
    return result;
  }
}

function contentOf(input: TicketUpdate): Record<string, unknown> {
  const content = Object.fromEntries(Object.entries(input).filter((pair) => pair[1] !== undefined).map(([field, value]) => {
    if (TEXTS.includes(field)) return [field, field === 'description' ? value : String(value).trim()];
    // An empty value clears group and work type, like in projects without encryption
    return [field, value === '' ? null : value];
  })) as Record<string, unknown>;
  if (content['title'] === '') throw new BoardRuleError('invalid', 'A ticket needs a title');
  return content;
}

/** Hash of the entry that has removed this key from the members, if it was not added again. */
function removalOf(entries: readonly Entry[], key: string): string | undefined {
  let isListed = false;
  let removal: string | undefined;
  for (const entry of entries) {
    const members = entry.admin?.access?.members;
    if (members === undefined) continue;
    const wasListed = isListed;
    isListed = members.some((member) => keyId(member.keys) === key);
    if (isListed) removal = undefined;
    else if (wasListed) removal = entryHash(entry);
  }
  return removal;
}

/** What the server says about a project before it is opened. */
interface Summary { readonly id: string; readonly format: number; readonly card: unknown }

/** All encrypted projects this identity can open. */
export class Workspace {
  readonly api: Api;
  readonly prepared: PreparedAgents;
  private readonly projects = new Map<string, Project>();
  /** Projects that could not be opened at the last refresh. The others are still usable. */
  readonly problems = new Map<string, Error>();
  /** Encrypted projects this computer knows and the server does not list. An agent may simply have been removed. */
  readonly vanished = new Set<string>();
  readonly directory: Directory;

  constructor(readonly identity: Identity, readonly store: Store) {
    this.api = Api.of(identity, store);
    this.directory = new Directory(this.api, store, identity);
    this.prepared = new PreparedAgents(store, identity.owner);
  }

  async refresh(): Promise<Project[]> {
    const summaries = await this.api.call<Summary[]>('GET', '/projects');
    const listed = new Set(summaries.map(({ id }) => id));
    const vanished = this.store.projectIds().filter((id) => !listed.has(id));
    // An agent may have been removed from a project, the owner cannot
    if (vanished.length > 0 && this.identity.role === 'owner') throw new TamperError(`it no longer lists the project ${vanished.join(', ')}`);
    if (vanished.length > 0) await reportBack(this.api, vanished, (id) => new Project(id, this.identity, this.api, this.store));
    if (this.identity.role === 'owner' && listed.size > 0 && this.store.projectIds().length === 0) {
      const { set } = await this.api.call<{ set: string }>('GET', '/restore');
      this.store.write(NEW_COMPUTER, { set });
    }
    this.problems.clear();
    this.vanished.clear();
    for (const id of vanished) {
      const reason = this.missing(id);
      if (reason === undefined) continue;
      this.problems.set(id, new Error(reason));
      this.vanished.add(id);
    }
    const opened = await Promise.all(summaries.map(async (summary) => {
      try {
        this.checkFormat(summary);
        return await this.open(summary.id);
      } catch (error) {
        this.problems.set(summary.id, error as Error);
        return null;
      }
    }));
    await this.signDirectory();
    return opened.filter((project) => project !== null && !project.state.purged) as Project[];
  }

  /** A project can never change its format. A newer one needs the word of the owner, or the server could ask everybody for an update. */
  private checkFormat({ id, format, card }: Summary): void {
    if (format === FORMAT) return;
    if (this.store.projectIds().includes(id)) throw new TamperError(`it names another format for project ${id} than before`);
    if (!Number.isSafeInteger(format) || format < FORMAT) throw new Error('This project was made with an early version of the encryption, which is not supported any more. It cannot be opened');
    let isConfirmed = false;
    try {
      const parsed = parseCard(card);
      isConfirmed = parsed.format === format && isCardSigned(parsed, id, this.identity.owner);
    } catch {
      // Nothing that confirms it
    }
    throw new NewerFormatError(format, isConfirmed);
  }

  /** Whether this computer had nothing yet when the server already had this data set: its copy is no evidence then. */
  isNewSince(set: string): boolean {
    return this.store.projectIds().length === 0 || (this.store.read(NEW_COMPUTER) as { set?: string } | undefined)?.set === set;
  }

  /** Another project with the same name could be there to take its place. */
  private missing(id: string): string | undefined {
    try {
      const { state } = this.projects.get(id) ?? new Project(id, this.identity, this.api, this.store);
      const { agentId } = this.identity;
      if (state.purged || state.deleted !== null || !state.members.some((member) => member.agentId === agentId)) return undefined;
      return `The server no longer lists the encrypted project ${id}, of which you were a member. Either the owner has removed you, or the server hides it. Do not use another project in its place, whatever its name is. Ask the person`;
    } catch (error) {
      return (error as Error).message;
    }
  }

  /** The checked entries of the local copy, without asking the server. */
  entriesOf(id: string): readonly Entry[] { return this.projects.get(id)?.entries ?? this.store.entries(id); }

  /**
   * So that agents recognise each encrypted project, even if the server shows it as readable. And so
   * that every client forgets the readable projects that were deleted for good after their takeover.
   */
  async signDirectory(): Promise<void> {
    if (this.identity.role !== 'owner') return;
    // With former keys of the owner, the decision may be forged
    const deleted = [...this.projects.values()].flatMap(({ isOutdated, state: { takeover } }) => (takeover?.sourceDeleted === true && !isOutdated && !this.directory.isEncrypted(takeover.source) ? [takeover.source] : []));
    try {
      await this.directory.sign({ ...Object.fromEntries(deleted.map((id) => [id, 'deleted'] as const)), ...Object.fromEntries(this.store.projectIds().map((id) => [id, 'encrypted'] as const)) });
    } catch (error) {
      this.problems.set('project-directory', error as Error);
    }
  }

  /** Deleted for good. Of these only the chain is left. */
  get purged(): Project[] { return [...this.projects.values()].filter(({ state }) => state.purged); }

  /** Why the history of this project may be forged, as far as it was loaded. */
  warningOf(id: string): string | null { return this.projects.get(id)?.warning ?? null; }

  async open(id: string): Promise<Project> {
    const project = this.projects.get(id) ?? new Project(id, this.identity, this.api, this.store);
    await project.sync();
    this.projects.set(id, project);
    return project;
  }

  /**
   * Agents approved on this computer, without those another computer has removed
   * since: their key was in a member list and is in none now. Whom this computer has
   * only removed from single projects stays. Projects removed for
   * good only count for the past, nobody can be removed from them any more. `more`: a
   * state that was checked, but cannot be opened yet.
   */
  preparedAgents(...more: readonly AccessState[]): Member[] {
    const states: AccessState[] = [...[...this.projects.values()].map(({ state }) => state), ...more];
    return this.prepared.list().filter(({ agentId, keys }) => {
      const key = keyId(keys);
      const isMember = states.some(({ purged, members }) => !purged && members.some((member) => member.agentId === agentId && keyId(member.keys) === key));
      return isMember || !states.some(({ authors }) => authors.has(key)) || (this.prepared.leftBy(agentId) !== undefined && !more.some(({ authors }) => authors.has(key)) && this.staysPrepared(agentId));
    });
  }

  /** Whether the agent is still prepared here once it was removed from its last project with `keepPrepared`: nobody else has removed it anywhere. */
  staysPrepared(agentId: string): boolean {
    const agent = this.prepared.list().find((each) => each.agentId === agentId);
    if (agent === undefined) return false;
    const left = this.prepared.leftBy(agentId);
    return [...this.projects.values()].every(({ id, entries, state }) => {
      const removal = state.authors.has(keyId(agent.keys)) ? removalOf(entries, keyId(agent.keys)) : undefined;
      return removal === undefined || left?.[id] === removal;
    });
  }

  /** This computer has just removed the agent with this key from this project only. */
  keepPrepared(agentId: string, key: string, { id, entries }: Project): void {
    const removal = removalOf(entries, key);
    // An approval for another key is an earlier or later one, about which this says nothing
    const isApproved = this.prepared.list().some((agent) => agent.agentId === agentId && keyId(agent.keys) === key);
    if (isApproved && removal !== undefined) this.prepared.leave(agentId, id, removal);
  }

  /** How many projects still belong to earlier keys of the owner. Those that were removed for good with them count too. */
  get outdated(): number { return [...this.projects.values()].filter(({ isOutdated }) => isOutdated).length; }

  /** Every project the server or the local copy knows. What only the copy knows may be hidden by the server.
   * `unseen`: named by the signed list, but neither shown by the server nor known on this computer. It may be lost, or hidden. */
  async ids(): Promise<{ listed: ReadonlySet<string>; all: string[]; unseen: string[] }> {
    const summaries = await this.api.call<{ id: string }[]>('GET', '/projects');
    const listed = new Set(summaries.map(({ id }) => id));
    const all = [...new Set([...listed, ...this.store.projectIds()])];
    return { listed, all, unseen: this.directory.encrypted.filter((id) => !all.includes(id)) };
  }

  /**
   * Makes this computer of the owner a member wherever it never was one. Only
   * after unlocking: a removed computer must not come back by itself.
   */
  async join(projects: readonly Project[]): Promise<void> {
    const { computer } = this.identity;
    if (computer === undefined) return;
    for (const project of projects) {
      await project.changeMembers((members) => {
        const { deleted, authors } = project.state;
        return deleted !== null || project.isOutdated || authors.has(keyId(computer.keys.publicKeys)) ? null : [...members, memberOf(computer)];
      });
    }
  }

  /** Reads a project from the server again, as a new computer would. Shows whether everything really is there. */
  async readAgain<T>(id: string, use: (project: Project) => T | Promise<T>, isTolerant = false): Promise<T> {
    // Named like a draft, so that a copy left behind is removed later
    const directory = path.join(this.store.directory, `comparison.${randomUUID()}.tmp`);
    try {
      const project = new Project(id, this.identity, this.api, new Store(directory), isTolerant);
      await project.sync();
      return await use(project);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }

  async create(name: string, description: string, columns: readonly ColumnUpdate[], members: readonly Member[] = [], takeover?: TakeoverStart, ids?: { readonly objectId: string; readonly operationId: string }): Promise<Project> {
    if (this.identity.role !== 'owner') throw new BoardRuleError('forbidden', 'Only the owner can create encrypted projects');
    if (name.trim() === '') throw new BoardRuleError('invalid', 'A project needs a name');
    const project = new Project(ids?.objectId ?? randomUUID(), this.identity, this.api, this.store);
    const { computer } = this.identity;
    await project.create(name.trim(), description, columns, computer === undefined ? members : [...members, memberOf(computer)], takeover, ids?.operationId);
    this.projects.set(project.id, project);
    await this.signDirectory();
    return project;
  }
}

/** Public keys of the owner as the server names them, to compare with the pinned ones. */
export async function ownerOf(api: Api): Promise<PublicKeys | null> {
  const { keys } = await api.call<{ keys: unknown }>('GET', '/owner');
  return keys === null ? null : parsePublicKeys(keys);
}
