import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { BLOCK_CAPACITY, BLOCK_SIZE, blockHash, isBlockId, isPaddedCount, openBlock, paddedCount, sealBlock, SEALED_BLOCK_SIZE, type Block } from '../../../src/e2e/block.js';
import { deriveKey, encrypt } from '../../../src/e2e/cipher.js';
import { openFile, pack, unpack, type OpenedChange, type PackedChange, type PlacedFile } from '../../../src/e2e/payload.js';

const key = randomBytes(32);
const context = { projectId: 'project-1', epoch: 1 };
const read = (blocks: readonly Block[], without: readonly number[] = []): OpenedChange[] =>
  unpack(blocks.map(({ id }) => id), blocks.map(({ data }, index) => (without.includes(index) ? null : data)), context, key);
/** Blocks with any head, as a changed client could write them. */
const forged = (head: unknown, more = 1, size = 1): Block[] =>
  [Buffer.concat([Buffer.of(size >> 8, size & 255), Buffer.from(typeof head === 'string' ? head : JSON.stringify(head))]), ...Array.from({ length: more }, () => Buffer.from('{}'))].map((bytes) => sealBlock(bytes, context, key));

describe('blocks', () => {
  it('all have the same size and a random id, whatever is inside', () => {
    const blocks = [Buffer.alloc(0), Buffer.from('a'), randomBytes(BLOCK_CAPACITY)].map((bytes) => sealBlock(bytes, context, key));
    expect(blocks.map(({ data }) => data.length)).toEqual([SEALED_BLOCK_SIZE, SEALED_BLOCK_SIZE, SEALED_BLOCK_SIZE]);
    expect(new Set(blocks.map(({ id }) => id)).size).toBe(3);
    expect(blocks.every(({ id }) => isBlockId(id))).toBe(true);
    expect(openBlock(blocks[1] as Block, context, key).toString()).toBe('a');
    expect(blockHash((blocks[0] as Block).data)).not.toBe(blockHash((blocks[1] as Block).data));
    expect(() => sealBlock(randomBytes(BLOCK_CAPACITY + 1), context, key)).toThrow('Too much');
  });

  it('open only in their place and unchanged', () => {
    const block = sealBlock(Buffer.from('secret'), context, key);
    const changed = Buffer.from(block.data);
    changed[100] = (changed[100] as number) ^ 1;
    expect(() => openBlock({ ...block, data: changed }, context, key)).toThrow('changed');
    expect(() => openBlock({ ...block, id: 'a'.repeat(64) }, context, key)).toThrow('changed');
    expect(() => openBlock(block, { ...context, projectId: 'project-2' }, key)).toThrow('changed');
    expect(() => openBlock(block, { ...context, epoch: 2 }, key)).toThrow('changed');
    expect(() => openBlock({ ...block, data: block.data.subarray(1) }, context, key)).toThrow('Malformed');
    expect(() => openBlock({ ...block, id: 'x' }, context, key)).toThrow('Malformed');
    // Bytes behind the content, as only a changed client writes them
    const plain = Buffer.alloc(BLOCK_SIZE, 1);
    plain.writeUInt32BE(5);
    const nonce = randomBytes(12);
    const raw = (bytes: Buffer): Buffer => Buffer.concat([nonce, encrypt(deriveKey(key, 'block-key', Buffer.from(block.id, 'hex')), nonce, bytes, 'block', { format: 2, ...context, id: block.id })]);
    expect(() => openBlock({ id: block.id, data: raw(plain) }, context, key)).toThrow('Malformed');
    plain.writeUInt32BE(BLOCK_SIZE);
    expect(() => openBlock({ id: block.id, data: raw(plain) }, context, key)).toThrow('Malformed');
  });

  it('come in few different numbers', () => {
    expect([1, 2, 3, 5, 100, 128, 129, 300].map(paddedCount)).toEqual([2, 2, 4, 8, 128, 128, 256, 384]);
    expect([0, 1, 2, 3, 128, 192, 256].map(isPaddedCount)).toEqual([true, false, true, false, true, false, true]);
  });
});

describe('content of an entry', () => {
  it('comes back as it was, and small changes look the same', () => {
    const priority = pack([{ head: { kind: 'ticket.update' }, content: { priority: 'high' } }], context, key);
    const comment = pack([{ head: { kind: 'comment.create' }, content: { body: 'ü'.repeat(3000) } }], context, key);
    const deleted = pack([{ head: { kind: 'ticket.delete' } }], context, key);
    expect([priority, comment, deleted].map((blocks) => blocks.length)).toEqual([2, 2, 2]);
    expect(read(comment)).toEqual([{ head: { kind: 'comment.create' }, content: { body: 'ü'.repeat(3000) }, blocks: [(comment[1] as Block).id] }]);
    expect(read(deleted)).toEqual([{ head: { kind: 'ticket.delete' }, blocks: [] }]);
    // The empty block at the end says nothing, so it is not missed
    expect(read(deleted, [1])).toEqual(read(deleted));
  });

  it('can be large, with a file, and with more blocks than needed', () => {
    const file = randomBytes(3 * BLOCK_CAPACITY + 1);
    const changes: PackedChange[] = [{ head: { kind: 'draft.save' }, content: { title: 'T' }, file }, { head: { kind: 'draft.save' }, content: {}, file: Buffer.alloc(0) }];
    const blocks = pack(changes, context, key, 60);
    expect(blocks).toHaveLength(64);
    const [first, second] = read(blocks);
    const blockOf = (id: string): Buffer | null => blocks.find((block) => block.id === id)?.data ?? null;
    expect(openFile(first?.file as PlacedFile, blockOf, context, key)?.equals(file)).toBe(true);
    expect(openFile(first?.file as PlacedFile, () => null, context, key)).toBeNull();
    expect(() => openFile({ blocks: first?.file?.blocks ?? [], length: 5 }, blockOf, context, key)).toThrow('another length');
    expect(first?.blocks).toHaveLength(5);
    expect(second?.file).toMatchObject({ length: 0, blocks: [expect.any(String)] });
  });

  it('may need several blocks for its head', () => {
    const changes = Array.from({ length: 400 }, (_, index) => ({ head: { kind: 'ticket.update', objectId: `ticket-${String(index)}` }, content: { index } }));
    const opened = read(pack(changes, context, key));
    expect(opened.map(({ content }) => content?.['index'])).toEqual(changes.map((_, index) => index));
  });

  it('is null where blocks were removed for good. The head stays', () => {
    const blocks = pack([{ head: { objectId: 'a' }, content: { title: 'A' }, file: Buffer.from('f') }, { head: { objectId: 'b' }, content: { title: 'B' } }], context, key);
    expect(read(blocks, [1, 2])).toMatchObject([{ head: { objectId: 'a' }, content: null, file: { length: 1 } }, { content: { title: 'B' } }]);
    expect(() => read(blocks, [0])).toThrow('head of the entry is missing');
    const large = pack(Array.from({ length: 400 }, () => ({ head: { kind: 'x'.repeat(50) } })), context, key);
    expect(() => read(large, [1])).toThrow('head of the entry is missing');
  });

  it('is refused if a member has built it wrongly', () => {
    const place = { blocks: [1], length: 2 };
    expect(() => read(forged({ changes: [{ content: { blocks: [9], length: 2 } }] }))).toThrow('not in its entry');
    expect(() => read(forged({ changes: [{ content: { blocks: [0], length: 2 } }] }))).toThrow('used twice');
    expect(() => read(forged({ changes: [{ content: place }, { content: place }] }))).toThrow('used twice');
    expect(() => read(forged({ changes: [{ content: { ...place, length: 1 } }] }))).toThrow('another length');
    for (const wrong of [null, { blocks: [], length: 0 }, { blocks: ['1'], length: 2 }, { blocks: [1], length: -1 }, { blocks: [1, 2], length: 2 }, { ...place, note: 'x' }]) expect(() => read(forged({ changes: [{ content: wrong }] }))).toThrow('Malformed place');
    for (const wrong of ['no json', '[]', { changes: 1 }, { changes: [1] }, { changes: [], note: 'x' }]) expect(() => read(forged(wrong))).toThrow('Malformed');
    expect(() => read(forged({ changes: [] }, 1, 0))).toThrow('Malformed head');
    expect(() => read(forged({ changes: [] }, 1, 9))).toThrow('Malformed head');
    expect(() => read([sealBlock(Buffer.of(1), context, key)])).toThrow('Malformed head');
    expect(() => unpack([], [], context, key)).toThrow('not in its entry');
    // No ticket would name it, so nobody could remove it for good
    expect(() => read([...forged({ changes: [{}] }), sealBlock(Buffer.from('hidden'), context, key)])).toThrow('belongs to nothing');
    expect(() => pack([{ head: {}, file: Buffer.alloc(8192 * 8188) }], context, key)).toThrow('too much for one entry');
  });

  it('keeps any text as it is', () => {
    expect(read(pack([{ head: {}, content: { text: '\ud800 🔐' } }], context, key))[0]?.content).toEqual({ text: '\ud800 🔐' });
  });
});
