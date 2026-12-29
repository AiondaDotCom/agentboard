import { createHmac } from 'node:crypto';
import { BLOCK_CAPACITY, paddedCount } from '../../src/e2e/block.js';
import { TAKEOVER_BLOCKS } from './project.js';
import type { PlannedItem } from './take-over-attachments.js';

/**
 * The server knew the old project. So all entries of a takeover have the same size and each
 * one mixes parts of many tickets, in an order that follows from the secret seed. Nothing
 * tells which old ticket an entry is about.
 */
export interface Parts { readonly parts: readonly (readonly PlannedItem[])[]; readonly count: number }

/** Kind, ids and lengths of one change in the head of an entry, with room to spare. */
const HEAD_BYTES = 400;
/** One position in the list of blocks. */
const POSITION_BYTES = 6;

const blocksFor = (bytes: number): number => Math.max(1, Math.ceil(bytes / BLOCK_CAPACITY));

function sizeOf({ kind, texts, values, order, file }: PlannedItem): { blocks: number; head: number } {
  const content = kind === 'ticket.delete' ? 0 : blocksFor(Buffer.byteLength(JSON.stringify({ ...texts, ...values, order })));
  const blocks = content + (file === undefined ? 0 : blocksFor(file.length));
  return { blocks, head: HEAD_BYTES + POSITION_BYTES * blocks };
}

/** Blocks of every entry, also of the first one with these texts. */
export function countFor(all: readonly PlannedItem[], start: Readonly<Record<string, unknown>> = {}): number {
  const first = blocksFor(Buffer.byteLength(JSON.stringify(start))) + 1;
  return paddedCount(all.reduce((most, item) => { const { blocks, head } = sizeOf(item); return Math.max(most, blocks + blocksFor(head)); }, Math.max(TAKEOVER_BLOCKS, first)));
}

/**
 * `all` are all items of the takeover, `open` those that are not written yet: after an interruption, the entries keep their size.
 * `least` is the size of the first entry. Only what was added before the old project was locked can make the others larger.
 */
export function mixed(all: readonly PlannedItem[], open: readonly PlannedItem[], seed: string, least = 0): Parts {
  const count = Math.max(countFor(all), least);
  const place = ({ kind, objectId }: PlannedItem): string => createHmac('sha256', Buffer.from(seed, 'hex')).update(`place:${kind}:${objectId}`).digest('hex');
  const shuffled = open.map((item) => ({ item, at: place(item) })).sort((a, b) => (a.at < b.at ? -1 : 1));
  const parts: PlannedItem[][] = [];
  let [blocks, head] = [Infinity, 0];
  for (const { item } of shuffled) {
    const size = sizeOf(item);
    if (blocks + size.blocks + blocksFor(head + size.head) > count) {
      parts.push([]);
      [blocks, head] = [0, 0];
    }
    parts.at(-1)?.push(item);
    blocks += size.blocks;
    head += size.head;
  }
  return { parts, count };
}
