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

/** `all` are all items of the takeover, `open` those that are not written yet: after an interruption, the entries keep their size. */
export function mixed(all: readonly PlannedItem[], open: readonly PlannedItem[], seed: string): Parts {
  const largest = Math.max(TAKEOVER_BLOCKS, ...all.map((item) => { const { blocks, head } = sizeOf(item); return blocks + blocksFor(head); }));
  const count = paddedCount(largest);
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
