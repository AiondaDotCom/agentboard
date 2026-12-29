import { describe, expect, it } from 'vitest';
import { newKey } from '../../src/e2e/cipher.js';
import { pack, type PackedChange } from '../../src/e2e/payload.js';
import type { PlannedItem } from '../src/take-over-attachments.js';
import { mixed, type Parts } from '../src/take-over-parts.js';

/** What the server sees of a takeover must not tell which old ticket an entry is about. */
const SEED = 'ab'.repeat(32);
const ticket = (number: number, size = 100): PlannedItem => ({ kind: 'ticket.create', objectId: `ticket-${String(number).padStart(6, '0')}`, texts: { title: 'x'.repeat(size) }, order: number });
const image = (number: number, size: number): PlannedItem => ({ kind: 'draft.screenshot', objectId: `screenshot-${String(number).padStart(6, '0')}`, parentId: 'ticket-000001', texts: { info: '{}' }, file: Buffer.alloc(size, 1), order: number });
const tickets = (count: number, size?: number): PlannedItem[] => Array.from({ length: count }, (_, index) => ticket(index, size));
const idsOf = ({ parts }: Parts): string[] => parts.flat().map(({ objectId }) => objectId);
/** As it is really encrypted. */
const blocksOf = ({ parts, count }: Parts): number[] => parts.map((part) => pack(part.map(({ kind, objectId, parentId, texts, order, file }): PackedChange => ({
  head: { kind, objectId, ...(parentId === undefined ? {} : { parentId }) }, ...(texts === undefined ? {} : { content: { ...texts, order } }), ...(file === undefined ? {} : { file }),
})), { projectId: 'project-0001', epoch: 1 }, newKey(), count).length);

describe('the entries of a takeover', () => {
  it.each<[string, PlannedItem[]]>([
    ['one short ticket', tickets(1)], ['many short ones', tickets(400)], ['long ones', tickets(20, 90_000)], ['one that is larger than everything else', [...tickets(150), ticket(999, 3_000_000)]],
    ['images', [...tickets(100), image(1, 700_000), image(2, 5_000_000), image(3, 10)]], ['deletions without content', [...tickets(30), ...tickets(30).map(({ objectId }): PlannedItem => ({ kind: 'ticket.delete', objectId }))]],
  ])('all have the same size: %s', (_what, items) => {
    const result = mixed(items, items, SEED);
    expect(new Set(blocksOf(result))).toEqual(new Set([result.count]));
    expect(result.parts.every((part) => part.length > 0)).toBe(true);
    // Everything once
    expect(result.parts.flat()).toHaveLength(items.length);
    expect(new Set(result.parts.flat())).toEqual(new Set(items));
  });

  it('mix the tickets in an order that nobody can calculate without the seed', () => {
    const items = tickets(300);
    const ids = idsOf(mixed(items, items, SEED));
    expect(ids).not.toEqual(items.map(({ objectId }) => objectId));
    expect(ids).toEqual(idsOf(mixed([...items].reverse(), [...items].reverse(), SEED)));
    expect(ids).not.toEqual(idsOf(mixed(items, items, 'cd'.repeat(32))));
    // Each entry has old and new tickets
    const { parts } = mixed(items, items, SEED);
    expect(parts.length).toBeGreaterThan(2);
    for (const part of parts.slice(0, -1)) {
      const orders = part.map(({ order }) => order ?? 0);
      expect(Math.min(...orders)).toBeLessThan(100);
      expect(Math.max(...orders)).toBeGreaterThanOrEqual(200);
    }
  });

  it('keep their size after an interruption, and nothing is in them twice', () => {
    const items = [...tickets(200), image(1, 1_500_000)];
    const whole = mixed(items, items, SEED);
    expect(whole.parts.length).toBeGreaterThan(2);
    for (let done = 1; done <= whole.parts.length; done++) {
      const written = whole.parts.slice(0, done).flat();
      const rest = mixed(items, items.filter((item) => !written.includes(item)), SEED);
      expect(rest.count).toBe(whole.count);
      expect([...written.map(({ objectId }) => objectId), ...idsOf(rest)]).toEqual(idsOf(whole));
      expect(rest.parts).toEqual(whole.parts.slice(done));
    }
  });

  it('are none if there is nothing left', () => {
    expect(mixed(tickets(3), [], SEED).parts).toEqual([]);
    expect(mixed([], [], SEED)).toEqual({ parts: [], count: 64 });
  });
});
