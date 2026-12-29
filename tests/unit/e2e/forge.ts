import { randomUUID } from 'node:crypto';
import { applyEntry, emptyBoard, type BoardState, type ChangeContent } from '../../../src/e2e/board.js';
import { appendEntry, commit, type ChainChange, type ChainEntry, type Closing } from '../../../src/e2e/chain.js';
import { newKey } from '../../../src/e2e/cipher.js';
import type { Encodable } from '../../../src/e2e/encoding.js';
import { envelopeHash, sealBytes, sealText, type Envelope, wrapProjectKey, type WrappedKey } from '../../../src/e2e/wrapped-key.js';
import { generateKeyPair, type KeyPair, type PublicKeys } from '../../../src/e2e/keys.js';
import { memberListHash, signMemberList, type Member } from '../../../src/e2e/membership.js';

/** One change as a test describes it. */
export interface Wish {
  kind: string;
  id?: string;
  parentId?: string;
  texts?: Record<string, string>;
  values?: Record<string, Encodable>;
  refers?: { seq: number; hash: string };
  members?: Member[];
  versions?: Record<string, number>;
  /** Texts written by somebody else, or with the key of another epoch. */
  textAuthor?: KeyPair;
  textEpoch?: number;
  /** Leaves this member without a project key. */
  forgotten?: Member;
  /** Gets the project keys of these epochs in addition, as a new owner needs them. */
  allKeysFor?: { keys: PublicKeys; epochs: number[] };
  /** Large content, sent beside the entry. */
  file?: { field: string; content: Uint8Array };
  /** Leaves out texts and values completely instead of sending none. */
  bare?: boolean;
  epochs?: number[];
  /** For a closing entry. */
  closing?: Closing;
}
export interface Submission { entry: ChainEntry; contents: ChangeContent[]; keys: WrappedKey[]; files: Envelope[] }

/** Signs anything, allowed or not, the way a modified client could. */
export class Forge {
  readonly projectId = randomUUID();
  readonly keys = new Map([[1, newKey()]]);
  state: BoardState;

  /** Newest first, as a client knows them. */
  former: PublicKeys[] = [];

  constructor(public owner: KeyPair = generateKeyPair()) {
    this.state = emptyBoard(this.projectId, owner.publicKeys);
  }

  sign(author: KeyPair, wishes: Wish[], overrides: Partial<Pick<ChainEntry, 'epoch' | 'time' | 'operationId' | 'projectId' | 'takeover'>> = {}): Submission {
    const epoch = overrides.epoch ?? this.state.epoch;
    const wrapped: WrappedKey[] = [];
    const contents: ChangeContent[] = [];
    const files: Envelope[] = [];
    const changes = wishes.map((wish): ChainChange => {
      const { kind, id = this.projectId, parentId, texts = {}, values = {}, refers, members } = wish;
      if (members !== undefined) {
        if (!this.keys.has(epoch)) this.keys.set(epoch, newKey());
        wrapped.push(...[this.owner.publicKeys, ...members.filter((member) => member !== wish.forgotten).map((member) => member.keys)].map((keys) => wrapProjectKey(this.keys.get(epoch) as Buffer, this.projectId, epoch, keys)));
        for (const each of wish.allKeysFor?.epochs ?? []) wrapped.push(wrapProjectKey(this.keys.get(each) as Buffer, this.projectId, each, wish.allKeysFor?.keys as PublicKeys));
        const list = signMemberList({ projectId: this.projectId, epoch, members, wrapped }, this.state.list, author);
        contents.push({ list });
        return { kind, objectId: id, sealed: { list: memberListHash(list) } };
      }
      if (wish.bare === true) {
        contents.push({});
        return { kind, objectId: id, ...(parentId === undefined ? {} : { parentId }), ...(wish.closing === undefined ? {} : { closing: wish.closing }), ...(wish.epochs === undefined ? {} : { epochs: wish.epochs }) };
      }
      const objectType = kind === 'draft.screenshot' ? 'screenshot' : kind.split('.')[0] ?? '';
      const before = objectType === 'ticket' ? this.state.tickets.get(id)?.sealed : objectType === 'project' ? this.state.sealed : undefined;
      const sealed = Object.fromEntries(Object.entries(texts).map(([field, text]) =>
        [field, sealText(text, { projectId: this.projectId, objectType, objectId: id, field }, wish.versions?.[field] ?? (before?.[field]?.version ?? 0) + 1, wish.textEpoch ?? epoch, this.keys.get(epoch) as Buffer, wish.textAuthor ?? author)]));
      const plain = Object.entries(values).map(([field, value]) => [field, commit(value, { projectId: this.projectId, objectId: id, field })] as const);
      if (wish.file !== undefined) {
        const { field, content } = wish.file;
        files.push(sealBytes(content, { projectId: this.projectId, objectType, objectId: id, field }, wish.versions?.[field] ?? 1, wish.textEpoch ?? epoch, this.keys.get(epoch) as Buffer, wish.textAuthor ?? author));
      }
      const file = wish.file === undefined ? {} : { [wish.file.field]: envelopeHash(files.at(-1) as Envelope) };
      contents.push({ sealed, plain: Object.fromEntries(plain.map(([field, { opening }]) => [field, opening])) });
      return {
        kind, objectId: id, ...(parentId === undefined ? {} : { parentId }), ...(refers === undefined ? {} : { refers }),
        sealed: { ...Object.fromEntries(Object.entries(sealed).map(([field, envelope]) => [field, envelopeHash(envelope)])), ...file },
        ...(wish.values === undefined ? {} : { plain: Object.fromEntries(plain.map(([field, { commitment }]) => [field, commitment])) }),
      };
    });
    const entry = appendEntry(this.state.head, { projectId: this.projectId, epoch, time: Date.now(), operationId: randomUUID(), changes, ...overrides }, author);
    return { entry, contents, keys: wrapped, files };
  }

  /** What a client does with an entry. The state only changes if it is accepted. */
  accept({ entry, contents }: { entry: ChainEntry; contents: (ChangeContent | null)[] }): BoardState {
    this.state = applyEntry(this.state, entry, contents, this.owner.publicKeys, this.former);
    return this.state;
  }

  do(author: KeyPair, ...wishes: Wish[]): Submission {
    const submission = this.sign(author, wishes);
    this.accept(submission);
    return submission;
  }

  /** What a person confirms on a client. The project follows with `ownerChange`. */
  confirm(next: KeyPair): void {
    this.former = [this.owner.publicKeys, ...this.former];
    this.owner = next;
  }

  /** The new keys take over this project. */
  ownerChange(members: Member[], more: Wish[] = [], epoch = this.state.epoch + 1, author = this.owner): Submission {
    const epochs = Array.from({ length: this.state.epoch }, (_, index) => index + 1);
    return this.sign(author, [{ kind: 'owner.change', bare: true }, { kind: 'members.update', members, allKeysFor: { keys: author.publicKeys, epochs } }, ...more], { epoch });
  }

  /** Without the project keys of `lost`, which are named. */
  changeWithout(lost: number[], members: Member[], named = lost): Submission {
    const epochs = Array.from({ length: this.state.epoch }, (_, index) => index + 1).filter((epoch) => !lost.includes(epoch));
    return this.sign(this.owner, [{ kind: 'owner.change', bare: true, epochs: named }, { kind: 'members.update', members, allKeysFor: { keys: this.owner.publicKeys, epochs } }], { epoch: this.state.epoch + 1 });
  }

  /** Ends a restore. Without `members`, for a project that was deleted for good. */
  close(set: string, members?: Member[], closing: Partial<Closing> = {}, more: Wish[] = [], author = this.owner): Submission {
    const decision: Wish = { kind: 'restore.close', bare: true, closing: { number: (this.state.closing?.number ?? 0) + 1, set, lost: [], dropped: [], purges: [], ...closing } };
    if (members === undefined) return this.sign(author, [decision, ...more]);
    return this.sign(author, [decision, { kind: 'members.update', members }, ...more], { epoch: this.state.epoch + 1 });
  }

  creation(members: Member[] = [], columns = ['todo', 'doing', 'done']): Submission {
    return this.sign(this.owner, [
      { kind: 'project.create', texts: { name: 'Project', ...Object.fromEntries(columns.map((id) => [`column:${id}`, id])) }, values: { columns } },
      { kind: 'members.update', members },
    ]);
  }
}
