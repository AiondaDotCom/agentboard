import { randomUUID } from 'node:crypto';
import { applyAccess, emptyAccess, type AccessState, type OwnerLine, type PlaceOf } from '../../../src/e2e/access.js';
import { blockHash } from '../../../src/e2e/block.js';
import type { BoardState, BoardTicket } from '../../../src/e2e/board.js';
import { newKey } from '../../../src/e2e/cipher.js';
import { parseEntry, signCard, signEntry, type Access, type Admin, type ChainHead, type Entry, type Member } from '../../../src/e2e/entry.js';
import { buildBoard, openEntry, stateChanges, type Step } from '../../../src/e2e/history.js';
import { keyId, type KeyPair } from '../../../src/e2e/keys.js';
import { pack, type PackedChange } from '../../../src/e2e/payload.js';
import type { StoredEntry } from '../../../src/e2e/wire.js';

export const COLUMNS = ['todo', 'doing', 'done'];
export const projectContent = (columns = COLUMNS): Record<string, unknown> => ({ name: 'Board', columns, ...Object.fromEntries(columns.map((id) => [`column:${id}`, id])) });
const hex = (): string => newKey().toString('hex');

export interface Wish { readonly changes?: readonly PackedChange[]; readonly admin?: Admin; readonly epoch?: number; readonly count?: number }

/** A project as every party sees it: what the server stores, and the board a client makes of it. */
export class World {
  readonly projectId = randomUUID();
  readonly stored: StoredEntry[] = [];
  readonly keys = new Map<number, Buffer>([[1, newKey()]]);
  access: AccessState;
  private readonly states: AccessState[] = [];
  private time = Date.UTC(2026, 0, 1);

  constructor(readonly owner: KeyPair, public line: OwnerLine = [owner.publicKeys]) { this.access = emptyAccess(this.projectId, line[0]); }

  get head(): ChainHead { return this.access.head; }
  /** Always as a new computer: from the chain and whatever is still there. */
  get board(): BoardState { return buildBoard(this.projectId, this.line[0], this.steps); }
  get steps(): Step[] {
    return this.stored.map((entry, index) => ({ ...openEntry(entry, this.keys.get(entry.entry.epoch)), access: this.states[index] as AccessState }));
  }

  readonly placeOf: PlaceOf = (id) => {
    for (const { entry } of this.stored) {
      const index = entry.blocks.findIndex((block) => block.id === id);
      if (index >= 0) return { seq: entry.seq, index };
    }
    return undefined;
  };

  members(members: readonly Member[], epoch = this.access.epoch, removed: readonly string[] = [], owner = this.owner): Access {
    const everyone = [owner.publicKeys, ...members.map(({ keys }) => keys)];
    return { members, removed, keys: Object.fromEntries(Array.from({ length: epoch }, (_, index) => index + 1).flatMap((each) => everyone.map((keys) => [`${String(each)}/${keyId(keys)}`, hex()]))) };
  }

  /** Signs, checks and stores an entry, as the server does. */
  write(author: KeyPair, { changes, admin, epoch = this.access.epoch, count }: Wish): Entry {
    if (!this.keys.has(epoch)) this.keys.set(epoch, newKey());
    const blocks = changes === undefined ? [] : pack(changes, { projectId: this.projectId, epoch }, this.keys.get(epoch) as Buffer, count);
    return this.accept(author, blocks, admin, epoch);
  }

  accept(author: KeyPair, blocks: readonly { id: string; data: Buffer }[], admin?: Admin, epoch = this.access.epoch): Entry {
    this.time += 1000;
    const signed = signEntry(this.head, { projectId: this.projectId, epoch, time: this.time, operationId: hex(), blocks: blocks.map(({ id, data }) => ({ id, hash: blockHash(data) })), ...(admin === undefined ? {} : { admin }) }, author);
    const entry = parseEntry(JSON.parse(JSON.stringify(signed)));
    this.access = applyAccess(this.access, entry, this.line, this.placeOf);
    this.states.push(this.access);
    this.stored.push({ entry, blocks: blocks.map(({ data }) => data) });
    const gone = new Set(admin?.remove?.blocks);
    if (this.access.purged) this.stored.forEach(({ entry: each }) => { for (const { id } of each.blocks) gone.add(id); });
    if (gone.size > 0) this.lose((id) => gone.has(id));
    return entry;
  }

  /** What a restored backup no longer has, or what was removed. */
  lose(isGone: (id: string, seq: number) => boolean): void {
    this.stored.forEach(({ entry, blocks }, index) => { this.stored[index] = { entry, blocks: blocks.map((data, position) => (isGone(entry.blocks[position]?.id as string, entry.seq) ? null : data)) }; });
  }

  start(members: readonly Member[] = [], admin: Partial<Admin> = {}, more: readonly PackedChange[] = [], content: Record<string, unknown> = {}): this {
    this.write(this.owner, { changes: [{ head: { kind: 'project.create', objectId: this.projectId }, content: { ...projectContent(), ...content } }, ...more], admin: { card: signCard(this.projectId, this.owner), access: this.members(members, 1), ...admin } });
    return this;
  }

  /** All blocks with content of this ticket, and everything of entries that do not count. */
  blocksOf(ticketId: string): string[] {
    return this.steps.flatMap(({ entry, content }) => {
      if (content === 'gone') return [];
      if (!('changes' in content)) return entry.blocks.map(({ id }) => id);
      return content.changes.flatMap(({ head, blocks }) => (head['objectId'] === ticketId || head['parentId'] === ticketId ? blocks : []));
    }).filter((id) => !this.access.removed.has(id));
  }

  purge(ticketId: string, refers: ChainHead = this.ticket(ticketId).deleted as ChainHead): Entry {
    const { border } = this.access;
    const rejected = [...this.board.refused.keys()].filter((seq) => seq > border).sort((a, b) => a - b);
    return this.write(this.owner, { changes: [{ head: { kind: 'ticket.purge', objectId: ticketId, refers: { seq: refers.seq, hash: refers.hash } } }], admin: { remove: { blocks: [...new Set(this.blocksOf(ticketId))], rejected } } });
  }

  ticket(id: string): BoardTicket {
    const ticket = this.board.tickets.get(id);
    if (ticket === undefined) throw new Error(`No ticket ${id}`);
    return ticket;
  }
  /** The owner writes the whole board down, as after a restored backup. */
  close(state: BoardState, members: readonly Member[], { changes = stateChanges(state), lostEpochs = [], remove }: { changes?: readonly PackedChange[]; lostEpochs?: readonly number[]; remove?: Admin['remove'] } = {}): Entry {
    const epoch = this.access.epoch + 1;
    const close = { number: (this.access.closing?.number ?? 0) + 1, set: 'data', dropped: [], lost: [] };
    return this.write(this.owner, { epoch, changes, admin: { close, access: this.members(members, epoch), ...(lostEpochs.length === 0 ? {} : { lostEpochs }), ...(remove === undefined ? {} : { remove }) } });
  }
  /** Why the last entry does not count. */
  get refusal(): string | undefined { return this.board.refused.get(this.head.seq); }
}

export const change = (kind: string, objectId: string, content?: Record<string, unknown>, more: Record<string, unknown> = {}, file?: Buffer): PackedChange =>
  ({ head: { kind, objectId, ...more }, ...(content === undefined ? {} : { content }), ...(file === undefined ? {} : { file }) });
