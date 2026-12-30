import { randomUUID } from 'node:crypto';
import type express from 'express';
import request from 'supertest';
import { applyAccess, emptyAccess, type AccessState } from '../../../src/e2e/access.js';
import { blockHash, sealBlock } from '../../../src/e2e/block.js';
import { newKey } from '../../../src/e2e/cipher.js';
import { parseEntry, signCard, signEntry, type Access, type Admin, type BlockRef, type Closing, type Entry, type Member } from '../../../src/e2e/entry.js';
import { wrappedKeyHash, wrapProjectKey, type WrappedKey } from '../../../src/e2e/wrapped-key.js';
import { generateKeyPair, keyId, type KeyPair, type PublicKeys } from '../../../src/e2e/keys.js';
import { BODY_TYPE, decodeBody, encodeBody, type StoredEntry, type Submission } from '../../../src/e2e/wire.js';

export type { Member, StoredEntry, Submission };

export interface Wish {
  /** Goes into the last block. The server never looks at it. */
  text?: string;
  count?: number;
  admin?: Admin;
  keys?: readonly WrappedKey[];
  epoch?: number;
  time?: number;
  operationId?: string;
  projectId?: string;
}

/**
 * A project of format 2 as the server sees it. Signs anything, allowed or not, the way
 * a modified client could. For the board itself, see `forge.ts`.
 */
export class SealedForge {
  keys = new Map([[1, newKey()]]);
  state: AccessState;
  /** Newest first, as a client knows them. */
  former: PublicKeys[] = [];
  /** Everything accepted, in order. */
  sent: Submission[] = [];

  constructor(public owner: KeyPair = generateKeyPair(), readonly projectId: string = randomUUID()) {
    this.state = emptyAccess(projectId, owner.publicKeys);
  }

  /** Continues on its own from here, like another copy of the project. */
  fork(): SealedForge {
    const copy = new SealedForge(this.owner, this.projectId);
    return Object.assign(copy, { keys: new Map(this.keys), state: this.state, former: [...this.former], sent: [...this.sent] });
  }

  sign(author: KeyPair, { text = 'x', admin, count = admin === undefined || this.state.head.seq === 0 || admin.remove !== undefined ? 2 : 0, keys = [], epoch = this.state.epoch, time = Date.now(), operationId = randomUUID(), projectId = this.projectId }: Wish = {}): Submission {
    if (!this.keys.has(epoch)) this.keys.set(epoch, newKey());
    const blocks = Array.from({ length: count }, (_, index) => sealBlock(Buffer.from(index === count - 1 ? text : `head ${String(index)}`), { projectId, epoch }, this.keys.get(epoch) as Buffer));
    const entry = signEntry(this.state.head, { projectId, epoch, time, operationId, blocks: blocks.map(({ id, data }) => ({ id, hash: blockHash(data) })), ...(admin === undefined ? {} : { admin }) }, author);
    return { entry, blocks: blocks.map(({ data }) => data), keys };
  }

  /** An entry with these blocks, whatever their ids are. */
  signWith(author: KeyPair, blocks: readonly BlockRef[], data: readonly Buffer[]): Submission {
    const { projectId, state: { head, epoch } } = this;
    return { entry: signEntry(head, { projectId, epoch, time: Date.now(), operationId: randomUUID(), blocks }, author), blocks: data, keys: [] };
  }

  /** Project keys of these epochs for the owner, and of the last one for everybody. */
  access(members: readonly Member[], epochs: readonly number[] = [this.state.epoch], removed = this.state.members.map(({ agentId }) => agentId).filter((id) => !members.some(({ agentId }) => agentId === id)), lost: readonly number[] = [...this.state.lostEpochs]): { access: Access; keys: WrappedKey[] } {
    const wrap = (epoch: number, keys: PublicKeys): WrappedKey => {
      if (!this.keys.has(epoch)) this.keys.set(epoch, newKey());
      return wrapProjectKey(this.keys.get(epoch) as Buffer, this.projectId, epoch, keys);
    };
    const newest = epochs.at(-1) as number;
    const wrapped = [...epochs.map((epoch) => wrap(epoch, this.owner.publicKeys)), ...members.flatMap(({ keys }) => Array.from({ length: newest }, (_, index) => index + 1).filter((epoch) => epoch === newest || (this.keys.has(epoch) && !lost.includes(epoch) && !this.state.wrappedKeys.has(`${String(epoch)}/${keyId(keys)}`))).map((epoch) => wrap(epoch, keys)))];
    return { access: { members, removed, keys: Object.fromEntries(wrapped.map((key) => [`${String(key.epoch)}/${key.recipient}`, wrappedKeyHash(key)])) }, keys: wrapped };
  }

  creation(members: readonly Member[] = [], source?: string): Submission {
    const { access, keys } = this.access(members);
    return this.sign(this.owner, { admin: { card: signCard(this.projectId, this.owner), access, ...(source === undefined ? {} : { takeover: { step: 'start', source } }) }, keys });
  }

  /** In a new epoch if somebody leaves. */
  membership(members: readonly Member[], author = this.owner): Submission {
    const isLeaving = this.state.members.some((old) => !members.some((member) => keyId(member.keys) === keyId(old.keys)));
    const epoch = this.state.epoch + (isLeaving ? 1 : 0);
    const { access, keys } = this.access(members, [epoch]);
    return this.sign(author, { admin: { access }, keys, epoch });
  }

  /** The person has confirmed other keys of the owner. */
  confirm(next: KeyPair): void {
    this.former = [this.owner.publicKeys, ...this.former];
    this.owner = next;
  }

  ownerChange(members: readonly Member[], { lost = [], remove }: { lost?: readonly number[]; remove?: readonly string[] } = {}): Submission {
    const card = signCard(this.projectId, this.owner);
    if (this.state.purged) return this.sign(this.owner, { admin: { owner: true, card } });
    const epoch = this.state.epoch + 1;
    const epochs = Array.from({ length: epoch }, (_, index) => index + 1).filter((each) => !lost.includes(each) && !this.state.lostEpochs.has(each));
    const { access, keys } = this.access(members, epochs, undefined, [...lost, ...this.state.lostEpochs]);
    return this.sign(this.owner, { admin: { owner: true, card, access, ...(lost.length === 0 ? {} : { lostEpochs: lost }), ...(remove === undefined ? {} : { remove: { blocks: remove, rejected: [] } }) }, keys, epoch, count: lost.length === 0 ? 0 : 2 });
  }

  closing(set: string, { members = this.state.members, number = (this.state.closing?.number ?? 0) + 1, lost = [], dropped = [], lostEpochs, remove, purge }: Partial<Closing> & { members?: readonly Member[]; lostEpochs?: readonly number[]; remove?: readonly string[]; purge?: boolean } = {}): Submission {
    const close: Closing = { number, set, lost, dropped };
    if (this.state.purged) return this.sign(this.owner, { admin: { close } });
    const epoch = this.state.epoch + 1;
    const { access, keys } = this.access(members, [epoch], [], [...lostEpochs ?? [], ...this.state.lostEpochs]);
    return this.sign(this.owner, {
      admin: {
        close, access, ...(lostEpochs === undefined ? {} : { lostEpochs }), ...(remove === undefined ? {} : { remove: { blocks: remove, rejected: [] } }),
        ...(purge === true ? { project: { step: 'purge', refers: { seq: 1, hash: this.state.head.hash } } } : {}),
      }, keys, epoch, count: purge === true || this.state.takeover?.status === 'running' ? 0 : 2,
    });
  }

  removal(blocks: readonly string[], rejected: readonly number[] = []): Submission {
    return this.sign(this.owner, { admin: { remove: { blocks, rejected } } });
  }

  purge(): Submission {
    const { seq, hash } = this.state.deleted ?? this.state.head;
    return this.sign(this.owner, { admin: { project: { step: 'purge', refers: { seq, hash } } } });
  }

  /** Applies it as every client does, after its way through the network. */
  accept(submission: Submission): AccessState {
    const { entry } = decodeBody(encodeBody(submission)) as Submission;
    this.state = applyAccess(this.state, parseEntry(entry), [this.owner.publicKeys, ...this.former], (id) => {
      const found = this.sent.find((each) => each.entry.blocks.some((block) => block.id === id))?.entry;
      return found === undefined ? undefined : { seq: found.seq, index: found.blocks.findIndex((block) => block.id === id) };
    });
    this.sent.push(submission);
    return this.state;
  }

  do(author: KeyPair, wish?: Wish): Submission {
    const submission = this.sign(author, wish);
    this.accept(submission);
    return submission;
  }

  /** What a client has of these entries. */
  stored(from = 1, to = this.sent.length): StoredEntry[] {
    return this.sent.slice(from - 1, to).map(({ entry, blocks }) => ({ entry, blocks }));
  }

  allKeys(): WrappedKey[] { return this.sent.flatMap(({ keys }) => keys); }
}

export const idsOf = ({ entry }: { readonly entry: Entry }): string[] => entry.blocks.map(({ id }) => id);

/** A request as clients send it, with bytes in both directions. */
export async function callServer(app: express.Express, method: 'get' | 'post' | 'put' | 'delete', route: string, headers: Readonly<Record<string, string>>, body?: object): Promise<{ status: number; body: any; size: number }> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const asked = request(app)[method](`/api/e2e${route}`).set(headers).buffer(true).parse((answer, done) => {
    const chunks: Buffer[] = [];
    answer.on('data', (chunk: Buffer) => { chunks.push(chunk); });
    answer.on('end', () => { done(null, Buffer.concat(chunks)); });
  });
  const answer = await (body === undefined ? asked : asked.set('Content-Type', BODY_TYPE).send(encodeBody(body)));
  const bytes = answer.body as Buffer;
  return { status: answer.status, size: bytes.length, body: answer.headers['content-type'] === BODY_TYPE ? decodeBody(bytes) : JSON.parse(bytes.toString()) as unknown };
}
