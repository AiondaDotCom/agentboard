import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { applyEntry, BoardRuleError, boundsOf, emptyBoard, instructionField, missingContent, ORIGIN, titleField, parseContents, ticketIdOf, type BoardState, type BoardTicket, type ChangeContent } from '../../src/e2e/board.js';
import { appendEntry, commit, entryHash, parseEntry, type ChainChange, type ChainEntry, type ChainHead, type Closing } from '../../src/e2e/chain.js';
import { newKey } from '../../src/e2e/cipher.js';
import { E2eError, type Encodable } from '../../src/e2e/encoding.js';
import { envelopeHash, openBytes, openText, sealBytes, sealText, unwrapProjectKey, wrapProjectKey, wrappedKeyHash, type Envelope, type WrappedKey } from '../../src/e2e/envelope.js';
import { keyId, parsePublicKeys, type KeyPair, type PublicKeys } from '../../src/e2e/keys.js';
import { DELETE_SOURCE } from '../../src/e2e/takeover.js';
import { memberListHash, signMemberList, type Member } from '../../src/e2e/membership.js';
import { isOutdated, OwnerChangedError } from '../../src/e2e/owner-change.js';
import { CLOSE, isLost, purgedIn } from '../../src/e2e/restore.js';
import type { SignedFile } from '../../src/e2e/attachments.js';
import { MAX_COLUMN_INSTRUCTION, type ColumnDef } from '../../src/types.js';
import { Api, ServerError } from './api.js';
import type { AttachmentChange } from './attachments.js';
import { Directory } from './directory.js';
import { memberOf } from './computer.js';
import { Files } from './files.js';
import { Past, reportBack } from './past.js';
import { PreparedAgents } from './prepared-agents.js';
import { isWorthAnotherAttempt } from './plain-operations.js';
import { route } from './route.js';
import { isRefusal, told, UncertainError } from './repeated.js';
import { Store, type Identity, type LocalEntry } from './store.js';

/** The server hides, changes or invents something. Nothing is written until this is cleared up. */
export class TamperError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(`Do not trust this server right now: ${message}`, options);
    this.name = 'TamperError';
  }
}

const COMPLETE_ID = 36;
const OUTDATED = 'This project still belongs to the earlier keys of the owner, so it can only be read. Whoever has those keys could have forged its history and members. The owner has to change it to the new keys first';
/** The data set of the server when this computer loaded its first project. */
const NEW_COMPUTER = 'new-computer.json';

/** Whoever confirms must be a person, and must know the fingerprint from somewhere else than this server. */
const unconfirmed = (role: Identity['role']): OwnerChangedError => new OwnerChangedError(role === 'owner'
  ? 'The keys of the owner were changed on another computer. Lock this one and unlock it with two of the new factors'
  : 'The owner has new keys, or somebody claims that. Nothing is written until a person has compared the new fingerprint with the owner and entered it here: "agentboard-client replace-owner" in a terminal. An AI must not do this');

interface Draft {
  /** The computer or agent that writes, or the owner. */
  readonly author: KeyPair;
  changes: ChainChange[];
  contents: ChangeContent[];
  files: SignedFile[];
  epoch: number;
  keys: WrappedKey[];
  /** Key of a new epoch. Used from the moment the server has accepted the change. */
  key?: Uint8Array;
  /** Of all steps, if there are several. */
  time?: number;
  /** Marks the entry as part of a takeover. */
  takeover?: true;
}
type Build = (draft: Draft) => Draft | Promise<Draft>;
type Texts = Readonly<Record<string, string>>;
type Values = Readonly<Record<string, Encodable>>;

/** Who signs a change. Only the owner decides about members, restores, approves and deletes for good. */
export type Writer = 'owner' | 'member' | 'new owner';

/** One change of a takeover, see take-over.ts. */
export interface TakeoverItem {
  readonly kind: 'ticket.create' | 'comment.create' | 'draft.save' | 'draft.screenshot' | 'diagram.save' | 'ticket.delete' | 'takeover.release' | 'takeover.reject';
  readonly objectId: string;
  readonly parentId?: string;
  readonly texts?: Texts;
  readonly values?: Values;
  readonly file?: AttachmentChange['file'];
}

export interface NewTicket {
  title: string; description?: string | undefined; blockedReason?: string | undefined; column?: string | undefined;
  priority?: string | undefined; workType?: string | null | undefined; group?: string | null | undefined; assignee?: string | null | undefined; dependsOn?: string[] | undefined;
}
export type TicketUpdate = { [K in keyof NewTicket]?: NewTicket[K] | undefined };

/** Shown instead of a text whose author encrypted it wrongly. Overwriting it repairs it. */
export const UNREADABLE = '⚠ This text cannot be decrypted';
/** Gone in every copy after a restore, and the owner has accepted that. */
export const LOST = '⚠ This content was lost when a backup was restored';
const RESTORED = 'The server was restored from a backup, and the owner has decided how this project goes on. This copy was changed to that. Look at the project again before you change anything';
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

/** One encrypted project: checks everything the server sends and signs everything it gets. */
export class Project {
  private current: BoardState;
  private readonly projectKeys = new Map<number, Uint8Array>();
  private readonly texts = new WeakMap<Envelope, string>();
  private queue: Promise<unknown> = Promise.resolve();
  private readonly chain: ChainEntry[] = [];
  private readonly listeners = new Set<(entry: ChainEntry) => void>();
  private readonly files: Files;
  /** Everything that can open a project key: current and former keys of the owner, or the one of the agent. */
  private readonly ownKeys: ReadonlyMap<string, KeyPair>;

  /** Other histories and what is known about them. */
  readonly past: Past;

  /** With `isTolerant`, content may be missing: only for the owner, who decides about that after a restore. */
  constructor(readonly id: string, private readonly identity: Identity, private readonly api: Api, private readonly store: Store, private readonly isTolerant = false) {
    this.files = new Files(id, api, store);
    this.past = new Past(id, api, store, identity);
    this.current = emptyBoard(id, identity.owner);
    this.ownKeys = new Map([identity.keys, ...identity.formerKeys ?? []].map((pair) => [keyId(pair.publicKeys), pair]));
    this.readCopy();
  }

  private readCopy(): void {
    const { id, identity, store } = this;
    for (const { entry, contents } of store.entries(id)) {
      try {
        this.current = applyEntry(this.current, entry, contents, identity.owner, identity.former);
      } catch (error) {
        throw new Error(`The local copy of project ${id} is damaged at entry ${String(entry.seq)}. ${(error as Error).message}`, { cause: error });
      }
      this.chain.push(entry);
    }
    // What is only in this copy, because it was deleted for good on the server, has to stay readable
    const own = this.past.keys().filter((key) => this.ownKeys.has(key.recipient) && this.current.wrappedKeys.get(`${String(key.epoch)}/${key.recipient}`) === wrappedKeyHash(key));
    for (const [epoch, key] of this.unwrap(this.current, own)) this.projectKeys.set(epoch, key);
    // The program may have ended between saving a deletion and carrying it out
    this.removePurged(this.chain);
  }

  get state(): BoardState { return this.current; }
  get entries(): readonly ChainEntry[] { return this.chain; }

  /** Without what `together` has only prepared. Its view inherits this. */
  readonly saved: Project = this;
  /** How many changes `together` has prepared so far. */
  readonly prepared: number = 0;
  /** Why nothing can be written although it can be read, or null. */
  get warning(): string | null { return isOutdated(this.current, this.identity.owner) ? OUTDATED : null; }

  /** Called for every checked entry that arrives, own ones included. */
  onEntry(listener: (entry: ChainEntry) => void): () => void {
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
    if (explained.kept === null) this.removePurged(explained.server, true);
    else this.past.putAside(explained.kept);
    this.chain.length = 0;
    this.projectKeys.clear();
    this.current = emptyBoard(this.id, this.identity.owner);
    this.readCopy();
    // Also with check access only, which loads nothing
    if (explained.kept !== null) this.removePurged(explained.server, true);
    return explained.kept !== null;
  }

  /** Keeps the project up to date with the events of the server. */
  follow(onProblem: (error: unknown) => void): () => void {
    return this.api.follow(this.id, (local) => {
      this.inOrder(async () => {
        if (local.entry.seq <= this.current.head.seq) return;
        const isNext = local.entry.seq === this.current.head.seq + 1 && local.entry.epoch === this.current.epoch;
        if (!isNext || local.contents.includes(null)) { await this.fetchNew(); return; }
        const { state, entries } = this.check(this.current, [local]);
        if ((await this.files.complete(state)).length > 0) { await this.fetchNew(); return; }
        this.take(state, entries);
      }).catch(onProblem);
    }, () => { this.sync().catch(onProblem); });
  }

  text(envelope: Envelope | null | undefined, objectType: string, objectId: string, field: string): string {
    if (envelope === null || envelope === undefined) return '';
    if (isLost(envelope)) return LOST;
    const known = this.texts.get(envelope);
    if (known !== undefined) return known;
    const key = this.projectKeys.get(envelope.epoch);
    const author = this.current.authors.get(envelope.author);
    if (key === undefined && this.current.lostEpochs.has(envelope.epoch)) return LOST;
    if (key === undefined || author === undefined) return UNREADABLE;
    try {
      const text = openText(envelope, { projectId: this.id, objectType, objectId, field }, key, author.keys);
      this.texts.set(envelope, text);
      return text;
    } catch {
      // One member must not be able to stop the board of everyone else
      return UNREADABLE;
    }
  }

  /** Large content from the local copy. Throws if its author encrypted it wrongly. */
  content(hash: string, ticketId: string, place: { objectType: string; objectId: string; field: string }): Buffer {
    if (this.current.lost.has(hash) && !this.files.has(ticketId, hash)) throw new E2eError(LOST);
    const envelope = this.files.read(ticketId, hash);
    const key = this.projectKeys.get(envelope.epoch);
    const author = this.current.authors.get(envelope.author);
    if (key === undefined && this.current.lostEpochs.has(envelope.epoch)) throw new E2eError(LOST);
    if (key === undefined || author === undefined) throw new E2eError('This content cannot be decrypted');
    return openBytes(envelope, { projectId: this.id, ...place }, key, author.keys);
  }

  // ---- Changes ----

  /** With `takeover`, the project copies a readable one and only the takeover can write until it is released. */
  async create(name: string, description: string, columns: readonly ColumnUpdate[], members: readonly Member[], takeover?: { source: string; origin: string }): Promise<void> {
    await this.write(() => {
      const key = newKey();
      const texts = { name, description, ...columnTexts(columns), ...(takeover === undefined ? {} : { [ORIGIN]: takeover.origin }) };
      const draft: Draft = { author: this.identity.keys, changes: [], contents: [], files: [], epoch: 1, keys: [], key };
      this.add(draft, 'project.create', 'project', this.id, texts, { columns: columns.map((column) => column.id) });
      this.addMembers(draft, members, new Map([[1, key]]));
      if (takeover !== undefined) {
        draft.takeover = true;
        draft.changes.push({ kind: 'takeover.start', objectId: this.id, parentId: takeover.source });
        draft.contents.push({});
      }
      return draft;
    }, 'owner');
  }

  /**
   * One entry of a takeover. Whatever is there already is left out, so repeating it
   * or running it twice at once adds nothing. With `head`, nothing else may have been added since.
   * Without `isTakeover`, it works in any other project of the owner.
   */
  addTakenOver(items: readonly TakeoverItem[], head?: ChainHead, isTakeover = true): Promise<void> {
    return this.write((draft) => {
      const { usedIds, tickets, takeover } = this.current;
      if (head !== undefined && head.hash !== this.current.head.hash && takeover?.status === 'running') throw new Error('The new project was changed since the comparison. Continue the takeover to compare again');
      if (isTakeover) draft.takeover = true;
      for (const { kind, objectId, parentId, texts, values = {}, file } of items) {
        const isDone = texts !== undefined ? usedIds.has(objectId) : kind === 'ticket.delete' ? (tickets.get(objectId)?.deleted ?? null) !== null : takeover?.status !== 'running';
        if (isDone) continue;
        if (kind.endsWith('.create')) this.add(draft, kind, kind.slice(0, -7), objectId, texts ?? {}, values, {}, parentId);
        else if (texts !== undefined) {
          const ticketId = parentId as string;
          const isScreenshot = kind === 'draft.screenshot';
          const version = isScreenshot ? tickets.get(ticketId)?.drafts.find(({ id }) => id === values['draft'])?.versions[0] : undefined;
          this.addAttachment(draft, {
            kind, objectType: isScreenshot ? 'screenshot' : kind.slice(0, -5), objectId, ticketId, texts, values, ...(file === undefined ? {} : { file }),
            ...(version === undefined ? {} : { refers: { seq: version.seq, hash: version.hash } }),
          });
        } else {
          draft.changes.push({ kind, objectId });
          draft.contents.push({});
        }
      }
      return draft;
    }, 'owner');
  }

  /** Deletes the readable project of the takeover for good. The entry is added once, also when this is repeated. */
  async deleteSource(adminKey: string): Promise<boolean> {
    const source = this.current.takeover?.source as string;
    const { purged } = this.current;
    let wiped: boolean | undefined;
    const remove = async (submission?: unknown): Promise<ChainHead> => {
      const answer = await this.api.call<{ wiped: boolean; head: ChainHead }>('DELETE', route`/takeovers/${source}`, { project_id: this.id, submission }, { 'X-Admin-Key': adminKey });
      ({ wiped } = answer);
      return answer.head;
    };
    await this.write((draft) => {
      if (this.current.purged !== purged) throw new BoardRuleError('changed', 'The new project was deleted for good in the meantime, so the old one would be the last copy. Nothing was deleted');
      if (this.current.takeover?.sourceDeleted === true) return draft;
      draft.takeover = true;
      draft.changes.push({ kind: DELETE_SOURCE, objectId: this.id, parentId: source });
      draft.contents.push({});
      return draft;
    }, 'owner', remove);
    // Decided earlier: only what is left, or what a backup has brought back
    if (wiped === undefined) await remove();
    return wiped === true;
  }

  /** `check` sees the newest state, also when somebody else was faster, and throws to refuse. The same in the next methods, see expected.ts. */
  updateProject(update: { name?: string | undefined; description?: string | undefined; columns?: readonly ColumnUpdate[] | undefined }, check?: () => void): Promise<void> {
    return this.write((draft) => {
      check?.();
      if (update.name?.trim() === '') throw new BoardRuleError('invalid', 'A project needs a name');
      const texts: Record<string, string> = {};
      const set = (field: string, text: string | undefined): void => {
        if (text !== undefined && text !== this.text(this.current.sealed[field], 'project', this.id, field)) texts[field] = text;
      };
      set('name', update.name);
      set('description', update.description);
      for (const column of update.columns ?? []) {
        set(titleField(column.id), column.title);
        // Left out, it stays. A column that was removed before starts without one
        set(instructionField(column.id), instructionOf(column) ?? (this.current.columns.includes(column.id) ? undefined : ''));
      }
      this.add(draft, 'project.update', 'project', this.id, texts, update.columns === undefined ? {} : { columns: update.columns.map((column) => column.id) }, this.current.sealed);
      return draft;
    });
  }

  /** `members` was made from the list as it is now. If another computer has changed that, somebody it has removed would be back. */
  setMembers(members: readonly Member[]): Promise<void> {
    const known = this.current.list;
    const versionOf = (list: BoardState['list']): string => (list === null ? '' : memberListHash(list));
    return this.write((draft) => {
      if (versionOf(this.current.list) !== versionOf(known)) throw new BoardRuleError('changed', 'The members of this project were changed in the meantime. Look at them again');
      const before = known?.members ?? [];
      return this.replaceMembers(draft, members, before.some((old) => !members.some((member) => keyId(member.keys) === keyId(old.keys))));
    }, 'owner');
  }

  /** For a change that fits any list, such as one member more or less. `null` if there is nothing to do. */
  async changeMembers(change: (members: readonly Member[]) => readonly Member[] | null): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      const members = change(this.current.list?.members ?? []);
      if (members === null) return;
      try {
        await this.setMembers(members);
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
   * `lostEpochs` are the project keys that are gone everywhere.
   */
  changeOwner(confirmed: ReadonlySet<string>, head: ChainHead, lostEpochs: readonly number[] = []): Promise<void> {
    return this.write((draft) => {
      // An earlier attempt had arrived after all, or another computer was faster
      if (this.warning === null) return draft;
      if (head.hash !== this.current.head.hash) throw new BoardRuleError('changed', 'The project was changed since you looked at it. Compare its members again');
      draft.changes.push({ kind: 'owner.change', objectId: this.id, ...(lostEpochs.length === 0 ? {} : { epochs: lostEpochs }) });
      draft.contents.push({});
      if (this.current.purged) return draft;
      const { computer } = this.identity;
      const own = computer === undefined ? [] : [memberOf(computer)];
      // Every computer has a new key now. The one in the list could be known to the thief
      const members = (this.current.list?.members ?? []).filter((member) => confirmed.has(keyId(member.keys)) && member.computer !== true);
      return this.replaceMembers(draft, [...members, ...own], true);
    }, 'new owner');
  }

  /** Ends a restore, see `restore.ts`. `members` are the ones the owner has checked, `values` replace lost ones. */
  close(closing: Closing, members: readonly Member[], values: ReadonlyMap<string, Values>, head: ChainHead): Promise<void> {
    return this.write((draft) => {
      if (head.hash !== this.current.head.hash) throw new BoardRuleError('changed', 'The project was changed since you looked at it. Look at it again');
      draft.changes.push({ kind: CLOSE, objectId: this.id, closing });
      draft.contents.push({});
      if (this.current.purged) return draft;
      this.replaceMembers(draft, members, true, false);
      for (const [id, given] of values) this.add(draft, id === this.id ? 'project.update' : 'ticket.update', 'ticket', id, {}, given);
      return draft;
    }, 'owner');
  }

  private replaceMembers(draft: Draft, members: readonly Member[], isNewEpoch: boolean, isReleasing = true): Draft {
    const keys = new Map(this.projectKeys);
    if (isNewEpoch) {
      draft.epoch = this.current.epoch + 1;
      draft.key = newKey();
      keys.set(draft.epoch, draft.key);
    }
    this.addMembers(draft, members, keys);
    if (!isReleasing) return draft;
    for (const ticket of this.current.tickets.values()) {
      if (ticket.deleted === null && ticket.assignee !== null && !members.some((member) => member.agentId === ticket.assignee)) {
        this.add(draft, 'ticket.update', 'ticket', ticket.id, {}, { assignee: null });
      }
    }
    return draft;
  }

  async createTicket(input: NewTicket): Promise<string> {
    const id = randomUUID();
    await this.write((draft) => {
      const { texts, values } = split(input);
      this.add(draft, 'ticket.create', 'ticket', id, texts, { column: boundsOf(this.current).first, ...values });
      return draft;
    });
    return id;
  }

  updateTicket(id: string, update: TicketUpdate, check?: (ticket: BoardTicket, changes: TicketUpdate) => void): Promise<void> {
    return this.write((draft) => {
      const ticket = this.requireTicket(id);
      const { texts, values } = split(update);
      const changedTexts = Object.fromEntries(Object.entries(texts).filter(([field, text]) => text !== this.text(ticket.sealed[field], 'ticket', id, field)));
      const changedValues = Object.fromEntries(Object.entries(values).filter(([field, value]) => JSON.stringify(value) !== JSON.stringify(ticket[field as keyof BoardTicket])));
      check?.(ticket, { ...changedTexts, ...changedValues });
      this.add(draft, 'ticket.update', 'ticket', id, changedTexts, changedValues, ticket.sealed);
      return draft;
    });
  }

  async addComment(ticketId: string, body: string, check?: (ticket: BoardTicket) => void): Promise<string> {
    const id = randomUUID();
    if (body.trim() === '') throw new BoardRuleError('invalid', 'A comment needs a text');
    await this.write((draft) => {
      const ticket = this.requireTicket(ticketId);
      check?.(ticket);
      this.add(draft, 'comment.create', 'comment', id, { body: body.trim() }, {}, {}, ticketId);
      return draft;
    });
    return id;
  }

  deleteTicket(id: string, check?: (ticket: BoardTicket) => void): Promise<void> {
    return this.simple('ticket.delete', () => { const ticket = this.requireTicket(id); check?.(ticket); return ticket.id; });
  }
  restoreTicket(id: string): Promise<void> { return this.simple('ticket.restore', () => id, undefined, 'owner'); }
  delete(): Promise<void> { return this.simple('project.delete', () => this.id); }
  restore(): Promise<void> { return this.simple('project.restore', () => this.id, undefined, 'owner'); }

  /** Only for the deletion the owner has seen: a restored and changed ticket survives. */
  purgeTicket(id: string, deletion: ChainHead): Promise<void> {
    return this.simple('ticket.purge', () => id, deletion, 'owner');
  }

  purge(deletion: ChainHead): Promise<void> {
    return this.simple('project.purge', () => this.id, deletion, 'owner');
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
    const wanted = id.trim().replace(/^#/, '').toLowerCase();
    const exact = this.current.tickets.get(wanted);
    const hits = exact === undefined && wanted.length >= 8 ? [...this.current.tickets.values()].filter((other) => other.deleted === null && other.id.startsWith(wanted)) : [];
    const ticket = exact ?? (hits.length === 1 ? hits[0] : undefined);
    if (ticket?.deleted !== null) throw new BoardRuleError('not_found', 'Ticket not found');
    return ticket;
  }

  /** One change of a draft or process diagram, see `attachments.ts`. */
  changeAttachment(build: () => AttachmentChange, by: Writer = 'member'): Promise<void> {
    return this.write((draft) => { this.addAttachment(draft, build()); return draft; }, by);
  }

  private addAttachment(draft: Draft, { kind, objectType, objectId, ticketId: parentId, version = 1, texts, values = {}, file, refers }: AttachmentChange): void {
    const named = refers === undefined ? {} : { refers };
    if (texts === undefined) {
      draft.changes.push({ kind, objectId, parentId, ...named });
      draft.contents.push({});
      return;
    }
    this.add(draft, kind, objectType, objectId, texts, values, Object.fromEntries(Object.keys(texts).map((field) => [field, { version: version - 1 }])), parentId);
    const change = draft.changes.pop() as ChainChange;
    const sealed = { ...change.sealed };
    if (file !== undefined) {
      const envelope = sealBytes(file.content, { projectId: this.id, objectType, objectId, field: file.field }, version, draft.epoch, this.projectKeys.get(draft.epoch) as Uint8Array, draft.author);
      const hash = envelopeHash(envelope);
      sealed[file.field] = hash;
      draft.files.push({ hash, ticketId: parentId, envelope });
    }
    draft.changes.push({ ...change, sealed, ...named });
  }

  private simple(kind: string, target: () => string, refers?: ChainHead, by: Writer = 'member'): Promise<void> {
    return this.write((draft) => {
      draft.changes.push({ kind, objectId: target(), ...(refers === undefined ? {} : { refers: { seq: refers.seq, hash: refers.hash } }) });
      draft.contents.push({});
      return draft;
    }, by);
  }

  private add(draft: Draft, kind: string, objectType: string, objectId: string, texts: Texts, values: Values, before: Readonly<Record<string, Pick<Envelope, 'version'>>> = {}, parentId?: string): void {
    if (Object.keys(texts).length + Object.keys(values).length === 0) return;
    const key = draft.key ?? this.projectKeys.get(draft.epoch);
    if (key === undefined) throw new E2eError('The project key is missing');
    const sealed = Object.fromEntries(Object.entries(texts).map(([field, text]) => {
      const version = Object.hasOwn(before, field) ? (before[field] as Pick<Envelope, 'version'>).version + 1 : 1;
      return [field, sealText(text, { projectId: this.id, objectType, objectId, field }, version, draft.epoch, key, draft.author)];
    }));
    const plain = Object.entries(values).map(([field, value]) => [field, commit(value, { projectId: this.id, objectId, field })] as const);
    draft.changes.push({
      kind, objectId, ...(parentId === undefined ? {} : { parentId }),
      sealed: Object.fromEntries(Object.entries(sealed).map(([field, envelope]) => [field, envelopeHash(envelope)])),
      plain: Object.fromEntries(plain.map(([field, { commitment }]) => [field, commitment])),
    });
    draft.contents.push({ sealed, plain: Object.fromEntries(plain.map(([field, { opening }]) => [field, opening])) });
  }

  private addMembers(draft: Draft, members: readonly Member[], keys: ReadonlyMap<number, Uint8Array>): void {
    const known = new Set(this.current.wrappedKeys.keys());
    for (const recipient of [this.identity.owner, ...members.map((member) => member.keys)]) {
      for (const [epoch, key] of keys) {
        // The current key for everyone, older ones only for whoever does not have them yet
        if (epoch === draft.epoch || !known.has(`${String(epoch)}/${keyId(recipient)}`)) draft.keys.push(wrapProjectKey(key, this.id, epoch, recipient));
      }
    }
    const list = signMemberList({ projectId: this.id, epoch: draft.epoch, members, wrapped: draft.keys }, this.current.list, this.identity.keys);
    draft.changes.push({ kind: 'members.update', objectId: this.id, sealed: { list: memberListHash(list) } });
    draft.contents.push({ list });
  }

  /**
   * Several changes as one signed entry: all of them or none. `work` gets a view of
   * the project in which each step is already done. It runs again if somebody else was faster.
   * Returns the entry if this operation was carried out by an earlier call. Then `work` counts for nothing.
   */
  async together(work: (staged: Project) => Promise<void>, operationId?: string): Promise<ChainEntry | undefined> {
    let staged: Project | undefined;
    try {
      return await this.writeOnce(async (draft) => {
        const base = this.current;
        const time = draft.time = Date.now();
        const files = { read: (ticketId: string, hash: string): Envelope => draft.files.find((file) => file.hash === hash)?.envelope ?? this.files.read(ticketId, hash) };
        const view = Object.assign(Object.create(this) as Project, {
          current: base, files, sync: () => Promise.resolve(),
          write: async (build: Build, by: Writer = 'member'): Promise<void> => {
            // One entry has one author
            if (by !== 'member') throw new BoardRuleError('forbidden', 'This needs the owner key, so it cannot be combined with other changes');
            const step = await build({ author: draft.author, changes: [], contents: [], files: [], epoch: base.epoch, keys: [] });
            if (step.changes.length === 0) return;
            const [changes, contents] = [[...draft.changes, ...step.changes], [...draft.contents, ...step.contents]];
            draft.files.push(...step.files);
            // Everything so far as the one entry it is going to be, so that the step fails that breaks a rule
            const entry = appendEntry(base.head, { projectId: this.id, epoch: base.epoch, time, operationId: 'together', changes }, draft.author);
            Object.assign(view, { current: applyEntry(base, entry, contents, this.identity.owner, this.identity.former), prepared: changes.length });
            Object.assign(draft, { changes, contents });
          },
        });
        staged = view;
        await work(view);
        return draft;
      }, operationId);
    } finally {
      // Previews keep the view: from now on it shows the real project
      for (const own of Object.keys(staged ?? {})) Reflect.deleteProperty(staged as Project, own);
    }
  }

  private async write(build: Build, by: Writer = 'member', deliver?: (body: unknown) => Promise<ChainHead>): Promise<void> {
    await this.writeOnce(build, undefined, by, deliver);
  }

  /**
   * Signs a change on top of the newest state. Somebody else being faster just means
   * building it again. Returns the entry of an earlier call with the same operation id.
   */
  private writeOnce(build: Build, operationId: string = randomUUID(), by: Writer = 'member', deliver?: (body: unknown) => Promise<ChainHead>): Promise<ChainEntry | undefined> {
    return this.inOrder(async () => {
      const { keys: own, computer, agentId } = this.identity;
      const authors = [own, ...(computer === undefined ? [] : [computer.keys])].map(({ publicKeys }) => keyId(publicKeys));
      // Also with the key from before a new pairing
      const isOwn = (author: string): boolean => authors.includes(author) || (agentId !== null && this.current.authors.get(author)?.agentId === agentId);
      const done = (): ChainEntry | undefined => this.chain.find((entry) => entry.operationId === operationId && isOwn(entry.author));
      for (let attempt = 1; ; attempt++) {
        const isNew = this.current.head.seq === 0;
        const isOther = (!isNew || attempt > 1) && await this.fetchNew();
        const earlier = done();
        if (earlier !== undefined) return earlier;
        // The change was meant for another state
        if (isOther) throw new BoardRuleError('changed', RESTORED);
        if (this.warning !== null && by !== 'new owner') throw new BoardRuleError('forbidden', this.warning);
        const author = by === 'member' ? this.writer() : this.identity.keys;
        const draft = await build({ author, changes: [], contents: [], files: [], epoch: this.current.epoch, keys: [] });
        if (draft.changes.length === 0) return undefined;
        const entry = appendEntry(this.current.head, { projectId: this.id, epoch: draft.epoch, time: draft.time ?? Date.now(), operationId, changes: draft.changes, ...(draft.takeover === undefined ? {} : { takeover: draft.takeover }) }, author);
        const local = { entry, contents: draft.contents };
        // The same rules as on the server, so that a refusal has a clear reason
        const state = applyEntry(this.current, entry, draft.contents, this.identity.owner, this.identity.former);
        let problem: unknown = new TamperError('it confirms a change that is not in the project');
        try {
          const body = { ...local, keys: draft.keys, files: draft.files.map(({ envelope }) => envelope) };
          const head = await this.send(() => deliver?.(body) ?? this.api.call('POST', isNew ? '/projects' : route`/projects/${this.id}/entries`, body));
          if (head.hash === entryHash(entry)) {
            if (draft.key !== undefined) this.projectKeys.set(draft.epoch, draft.key);
            for (const file of draft.files) this.files.save(file);
            this.take(state, [local]);
            this.past.addKeys(state, draft.keys);
            return undefined;
          }
        } catch (error) {
          if (error instanceof ServerError && error.code === 'version_conflict' && attempt < 8) continue;
          problem = error;
        }
        const refusal = problem instanceof ServerError && problem.code === 'owner_changed' ? unconfirmed(this.identity.role) : isRefusal(problem) ? problem : undefined;
        // There is nothing to look at, and the next attempt gets another project id
        if (isNew && refusal !== undefined) throw refusal;
        // The answer was lost, a refusal, or about an earlier call. Only the project itself tells whether the entry has arrived
        try { await this.fetchNew(); } catch (second) { throw new UncertainError(second instanceof TamperError || second instanceof OwnerChangedError ? second : problem); }
        const arrived = done();
        if (arrived !== undefined) return entryHash(arrived) === entryHash(entry) ? undefined : arrived;
        throw refusal ?? new UncertainError(problem);
      }
    });
  }

  /** The computer of the owner once it is a member. Before that, and for agents, the only key there is. */
  private writer(): KeyPair {
    const { computer, keys } = this.identity;
    if (computer === undefined) return keys;
    const id = keyId(computer.keys.publicKeys);
    if (this.current.list?.members.some((member) => keyId(member.keys) === id) === true) return computer.keys;
    if (this.current.authors.has(id)) throw new BoardRuleError('forbidden', 'This computer was removed from the project. If it is yours and safe, add it again under "Owner keys and computers"');
    return keys;
  }

  /** Repeats after a lost connection. The operation id makes sure it is executed once. */
  private async send(request: () => Promise<ChainHead>): Promise<ChainHead> {
    const since = Date.now();
    for (let attempt = 1; ; attempt++) {
      try {
        return await request();
      } catch (error) {
        // A refusal says nothing about an earlier attempt without an answer, unless the server looked for it first
        const isCertain = error instanceof ServerError && (attempt === 1 || error.code === 'version_conflict');
        if (isCertain) throw error;
        if (error instanceof ServerError) throw new Error(told(error), { cause: error });
        if (!isWorthAnotherAttempt(attempt, since)) throw error;
        await new Promise((resolve) => setTimeout(resolve, 300 * attempt));
      }
    }
  }

  // ---- Checking what the server sends ----

  /** Returns whether the owner has decided for another history, and this copy follows now. */
  private async fetchNew(): Promise<boolean> {
    try {
      await this.load();
      return false;
    } catch (error) {
      if (!(error instanceof TamperError) || !await this.follows()) throw error;
      await this.load();
      return true;
    }
  }

  /** Takes over everything new or nothing: a gap must not get into the local copy. */
  private async load(isRepeated = false): Promise<void> {
    // Deleted here by an order that no longer counts: the content has to come again
    const isIncomplete = !this.isTolerant && missingContent(this.current).length > 0;
    const { head } = this.current;
    let state = isIncomplete ? emptyBoard(this.id, this.identity.owner) : this.current;
    const added: LocalEntry[] = [];
    const keys: WrappedKey[] = [];
    for (;;) {
      const { seq, hash } = state.head;
      const answer = await this.api.call<{ entries: LocalEntry[]; keys: WrappedKey[]; head: ChainHead }>('GET', route`/projects/${this.id}/entries?after=${seq}`);
      if (answer.head.seq < seq || (answer.head.seq === seq && answer.head.hash !== hash)) {
        throw new TamperError(`it no longer has the last known entry ${String(seq)} of this project`);
      }
      const checked = this.check(state, answer.entries);
      state = checked.state;
      added.push(...checked.entries);
      keys.push(...answer.keys);
      if (state.head.seq === answer.head.seq && state.head.hash === answer.head.hash) break;
      if (answer.entries.length === 0 || state.head.seq >= answer.head.seq) throw new TamperError('it holds back entries');
      // If the rest never arrives, it is still known that there was more
      this.past.named(answer.head);
    }
    this.past.checkNamed([...isIncomplete ? [] : this.chain, ...added.map(({ entry }) => entry)]);
    if (isIncomplete) {
      const last = added[head.seq - 1]?.entry;
      if (last === undefined || entryHash(last) !== head.hash) throw new TamperError(`it no longer has the last known entry ${String(head.seq)} of this project`);
    }
    const missing = this.isTolerant ? [] : await this.files.complete(state);
    if (missing.length > 0) {
      // Perhaps removed for good a moment ago. Then the newest entries say so
      if (!isRepeated) { await this.load(true); return; }
      throw new TamperError(`files are missing that nobody deleted for good, in: ${missing.join(', ')}`);
    }
    if (isIncomplete) {
      // Known even if the program ends right here
      this.past.named(head);
      this.store.shorten(this.id, 0, () => undefined);
      this.chain.length = 0;
    }
    this.take(state, added, keys);
    if (isIncomplete) this.past.checkNamed(this.chain);
  }

  /** Only calculates. Content may be missing here, because its deletion can follow later. */
  private check(state: BoardState, added: readonly LocalEntry[]): { state: BoardState; entries: LocalEntry[] } {
    const entries = added.map(({ entry, contents }) => {
      try {
        const parsed = parseEntry(entry);
        const local = { entry: parsed, contents: parseContents(parsed, contents) };
        state = applyEntry(state, parsed, local.contents, this.identity.owner, this.identity.former);
        return local;
      } catch (error) {
        if (error instanceof OwnerChangedError) throw unconfirmed(this.identity.role);
        // Not checked yet, so it can be any text
        const number = Number.isSafeInteger(entry.seq) ? `entry ${String(entry.seq)}` : 'an entry';
        throw new TamperError(`${number} is not valid. ${(error as Error).message}`, { cause: error });
      }
    });
    return { state, entries };
  }

  /** Takes over checked entries: on disk, in memory, then for whoever listens. */
  private take(state: BoardState, added: readonly LocalEntry[], keys: readonly WrappedKey[] = []): void {
    const missing = this.isTolerant ? [] : missingContent(state);
    if (missing.length > 0) throw new TamperError(`content is missing that nobody deleted for good: ${missing.join(', ')}`);
    const opened = this.openKeys(state, keys);
    this.store.appendEntries(this.id, added);
    this.past.addKeys(state, keys);
    const wasOutdated = this.warning !== null;
    this.current = state;
    for (const [epoch, key] of opened) this.projectKeys.set(epoch, key);
    for (const { entry } of added) {
      this.chain.push(entry);
      this.removePurged([entry]);
      for (const listener of this.listeners) listener(entry);
    }
    if (wasOutdated) this.removePurged(this.chain);
  }

  /** Removes from the local copy what these entries deleted for good. */
  private removePurged(entries: readonly ChainEntry[], isConfirmed = false): void {
    // Signed with a former key of the owner, it may be forged. It counts once the owner has confirmed the project.
    // The history of the server can have that already, although nothing of it was loaded: see `Past.serverChain`
    if (this.warning !== null && !isConfirmed) return;
    const { tickets, project: isAll } = purgedIn(entries);
    if (!isAll && tickets.size === 0) return;
    this.past.removePurged(tickets, isAll, false);
    if (isAll) this.files.remove(null);
    for (const ticketId of tickets) this.files.remove(ticketId);
    this.store.removeContents(this.id, (entry, index) => {
      const change = entry.changes[index] as ChainChange;
      return isAll ? change.kind !== 'members.update' : tickets.has(ticketIdOf(change) ?? '');
    });
  }

  /** What was deleted for good with the earlier keys of the owner, and is still in the local copy. */
  heldBack(): string[] {
    if (this.warning === null) return [];
    const kept = this.store.entries(this.id).flatMap(({ entry, contents }) => entry.changes.filter((change, index) => contents[index] !== null && change.kind !== 'members.update'));
    const isKept = ({ kind, objectId }: ChainChange): boolean => kind === 'project.purge' || kept.some((change) => ticketIdOf(change) === objectId);
    return kept.length === 0 ? [] : this.chain.flatMap(({ changes }) => changes.filter((change) => change.kind.endsWith('.purge') && isKept(change)).map(({ objectId }) => objectId));
  }

  private unwrap(state: BoardState, keys: readonly WrappedKey[]): Map<number, Uint8Array> {
    const opened = new Map<number, Uint8Array>();
    for (const wrapped of keys) {
      if (this.projectKeys.has(wrapped.epoch) || opened.has(wrapped.epoch)) continue;
      const pair = this.ownKeys.get(wrapped.recipient);
      // Only kept, see `Past.addKeys`
      if (this.identity.role === 'agent' && pair === undefined && wrapped.recipient === keyId(state.owner)) continue;
      if (pair === undefined || state.wrappedKeys.get(`${String(wrapped.epoch)}/${wrapped.recipient}`) !== wrappedKeyHash(wrapped)) throw new TamperError('it sends a project key the owner did not sign');
      opened.set(wrapped.epoch, unwrapProjectKey(wrapped, this.id, wrapped.epoch, pair));
    }
    return opened;
  }

  /** Epochs whose key is for this client but did not arrive, and that nobody has given up. */
  unopened(state: BoardState = this.current): number[] {
    return [...state.wrappedKeys.keys()].flatMap((place) => {
      const [epoch, recipient = ''] = place.split('/');
      return this.ownKeys.has(recipient) && !state.lostEpochs.has(Number(epoch)) && !this.projectKeys.has(Number(epoch)) ? [Number(epoch)] : [];
    });
  }

  /** The keys the server sent, together with the known ones. All have to be there. */
  private openKeys(state: BoardState, keys: readonly WrappedKey[]): Map<number, Uint8Array> {
    const opened = this.unwrap(state, keys);
    // Otherwise a server could make every text unreadable and it would look like a mistake of the author
    const isMissing = this.unopened(state).some((epoch) => !opened.has(epoch));
    if (isMissing && !state.purged && !this.isTolerant) throw new TamperError('it holds back a project key');
    return opened;
  }

  private inOrder<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work);
    this.queue = result.catch(() => undefined);
    return result;
  }
}

function split(input: TicketUpdate): { texts: Texts; values: Values } {
  const given = Object.entries(input).filter((pair): pair is [string, string | string[] | null] => pair[1] !== undefined);
  const texts = given.filter(([field]) => TEXTS.includes(field)).map(([field, text]) => [field, field === 'description' ? text : String(text).trim()]);
  if (texts.some(([field, text]) => field === 'title' && text === '')) throw new BoardRuleError('invalid', 'A ticket needs a title');
  // An empty value clears group and work type, like in projects without encryption
  const values = given.filter(([field]) => !TEXTS.includes(field)).map(([field, value]) => [field, value === '' ? null : value]);
  return { texts: Object.fromEntries(texts) as Texts, values: Object.fromEntries(values) as Values };
}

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
    const summaries = await this.api.call<{ id: string }[]>('GET', '/projects');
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
    const opened = await Promise.all([...listed].map((id) => this.open(id).catch((error: unknown) => {
      this.problems.set(id, error as Error);
      return null;
    })));
    await this.signDirectory();
    return opened.filter((project) => project !== null && !project.state.purged) as Project[];
  }

  /** Whether this computer had nothing yet when the server already had this data set: its copy is no evidence then. */
  isNewSince(set: string): boolean {
    return this.store.projectIds().length === 0 || (this.store.read(NEW_COMPUTER) as { set?: string } | undefined)?.set === set;
  }

  /** Another project with the same name could be there to take its place. */
  private missing(id: string): string | undefined {
    try {
      const { state, text } = this.known(id);
      const { agentId } = this.identity;
      if (state.purged || state.deleted !== null || state.list?.members.some((member) => member.agentId === agentId) !== true) return undefined;
      const name = this.projects.has(id) ? ` "${text}"` : '';
      return `The server no longer lists this encrypted project${name}, of which you were a member. Either the owner has removed you, or the server hides it. Do not use another project in its place, whatever its name is. Ask the person`;
    } catch (error) {
      return (error as Error).message;
    }
  }

  /** The checked entries of the local copy, without asking the server. */
  entriesOf(id: string): readonly ChainEntry[] { return this.projects.get(id)?.entries ?? this.store.entries(id).map(({ entry }) => entry); }

  /** From the local copy alone. */
  private known(id: string): { state: BoardState; text: string } {
    const project = this.projects.get(id) ?? new Project(id, this.identity, this.api, this.store);
    return { state: project.state, text: project.text(project.state.sealed['name'], 'project', id, 'name') };
  }

  /** So that agents recognise each encrypted project, even if the server shows it as readable. */
  private async signDirectory(): Promise<void> {
    if (this.identity.role !== 'owner') return;
    try {
      await this.directory.sign(Object.fromEntries(this.store.projectIds().map((id) => [id, 'encrypted'])));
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

  /** Every project the server or the local copy knows. What only the copy knows may be hidden by the server. */
  /**
   * Agents approved on this computer, without those another computer has removed
   * since: their key was in a member list and is in none now. Projects removed for
   * good only count for the past, nobody can be removed from them any more. `more`: a
   * state that was checked, but cannot be opened yet.
   */
  preparedAgents(...more: readonly BoardState[]): Member[] {
    const states = [...[...this.projects.values()].map(({ state }) => state), ...more];
    return this.prepared.list().filter(({ agentId, keys }) => {
      const key = keyId(keys);
      const isMember = states.some(({ purged, list }) => !purged && list?.members.some((member) => member.agentId === agentId && keyId(member.keys) === key) === true);
      return isMember || !states.some(({ authors }) => authors.has(key));
    });
  }

  /** How many projects still belong to earlier keys of the owner. Those that were removed for good with them count too. */
  get outdated(): number { return [...this.projects.values()].filter(({ warning }) => warning !== null).length; }

  /** `unseen`: named by the signed list, but neither shown by the server nor known on this computer. It may be lost, or hidden. */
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
        return deleted !== null || project.warning !== null || authors.has(keyId(computer.keys.publicKeys)) ? null : [...members, memberOf(computer)];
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

  async create(name: string, description: string, columns: readonly ColumnUpdate[], members: readonly Member[] = [], takeover?: { source: string; origin: string }): Promise<Project> {
    if (this.identity.role !== 'owner') throw new BoardRuleError('forbidden', 'Only the owner can create encrypted projects');
    if (name.trim() === '') throw new BoardRuleError('invalid', 'A project needs a name');
    const project = new Project(randomUUID(), this.identity, this.api, this.store);
    const { computer } = this.identity;
    await project.create(name.trim(), description, columns, computer === undefined ? members : [...members, memberOf(computer)], takeover);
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
