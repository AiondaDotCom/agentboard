import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { HeldParts } from '../../../src/api/held-parts.js';
import { jsonBodies } from '../../../src/api/middleware/json-bodies.js';
import { StrangerMessages } from '../../../src/api/strangers.js';
import { toBase64 } from '../../../src/e2e/encoding.js';
import { inParts, Joined, parsePart, PART_SIZE, type Part } from '../../../src/e2e/parts.js';

const ID = '0'.repeat(36);
const body = Buffer.alloc(PART_SIZE * 2 + 1, 'ab');
const small = (index: number, count = 2, id = ID): [Part, string] => [{ id, index, count }, toBase64(Buffer.from(String(index)))];

describe('parts of a large message', () => {
  it('make up the same body again', () => {
    const parts = [...inParts(body)];
    const joined = new Joined(parts[0]?.part.id ?? '', 3);
    expect(parts.map(({ part }) => [part.index, part.count])).toEqual([[0, 3], [1, 3], [2, 3]]);
    const [first, second, third] = parts.map(({ part, body: piece }) => joined.add(part, piece));
    expect([first, second]).toEqual([undefined, undefined]);
    expect(third?.equals(body)).toBe(true);
  });

  it('are refused in another order, with another id or number, or too large', () => {
    for (const [first, ...rest] of [[small(1)], [small(0), small(0)], [small(0), small(1, 3)], [small(0), small(1, 2, '1'.repeat(36))]]) {
      const joined = new Joined(ID, 2);
      const add = (): void => { for (const [part, piece] of [first, ...rest] as [Part, string][]) joined.add(part, piece); };
      expect(add).toThrow(/missing/);
    }
    expect(() => new Joined(ID, 2).add(small(0)[0], toBase64(Buffer.alloc(PART_SIZE + 1)))).toThrow(/Too large/);
    for (const wrong of [null, undefined, {}, { id: 'x', index: 0, count: 1 }, { id: ID, index: 1, count: 1 }, { id: ID, index: -1, count: 1 }, { id: ID, index: 0.5, count: 1 }, { id: ID, index: 0, count: '1' }]) expect(() => parsePart(wrong, 5)).toThrow(/Malformed/);
    expect(() => parsePart({ id: ID, index: 0, count: 6 }, 5)).toThrow(/Too large/);
  });
});

describe('what the server holds', () => {
  const limits = { requestBytes: PART_SIZE * 3, answerBytes: PART_SIZE * 3, heldBytes: PART_SIZE * 5, sessionBytes: PART_SIZE * 4, lifetime: 1000 };
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('belongs to one connection and ends with the last part', () => {
    const held = new HeldParts(limits);
    expect(held.most).toBe(3);
    expect(held.collect('one', ...small(0))).toBeUndefined();
    expect(() => held.collect('two', ...small(1))).toThrow(/missing/);
    expect(held.collect('one', ...small(1))?.toString()).toBe('01');
    expect(() => held.collect('one', ...small(1))).toThrow(/missing/);

    held.keep('one', ID, body);
    expect(held.next('two', ID, 1)).toBeUndefined();
    expect(held.next('one', ID, 1)?.part).toEqual({ id: ID, index: 1, count: 3 });
    expect(held.next('one', ID, 2)?.body).toBe(toBase64(body.subarray(-1)));
    expect(held.next('one', ID, 2)).toBeUndefined();
    held.keep('one', ID, body);
    expect(held.next('one', ID, 3)).toBeUndefined();
  });

  it('is given up after a wrong part, after a while, and for something newer', () => {
    const held = new HeldParts(limits);
    held.collect('one', ...small(0));
    expect(() => held.collect('one', small(1)[0], 'no Base64')).toThrow(/Base64/);
    expect(() => held.collect('one', ...small(1))).toThrow(/missing/);

    held.collect('one', ...small(0, 3));
    vi.advanceTimersByTime(900);
    held.collect('one', ...small(1, 3));
    vi.advanceTimersByTime(900);
    expect(held.collect('one', ...small(2, 3))?.toString()).toBe('012');
    held.collect('one', ...small(0));
    vi.advanceTimersByTime(1001);
    expect(() => held.collect('one', ...small(1))).toThrow(/missing/);

    held.collect('one', ...small(0));
    held.collect('two', ...small(0));
    held.keep('three', ID, body);
    held.keep('four', ID, body);
    expect(held.next('four', ID, 1)).toBeDefined();
    // Who holds the most makes room
    held.keep('five', ID, body);
    expect(held.next('three', ID, 1)).toBeUndefined();
    expect(held.collect('one', ...small(1))?.toString()).toBe('01');
    expect(held.collect('two', ...small(1))?.toString()).toBe('01');
  });

  it('Acht kleine erste Teile einer Sitzung: do not push out the upload of another one', () => {
    const held = new HeldParts(limits);
    const id = (index: number): string => String(index).padStart(36, '0');
    held.collect('victim', ...small(0, 3));
    for (let index = 0; index < 100; index++) held.collect('attacker', ...small(0, 3, id(index)));
    held.collect('victim', ...small(1, 3));
    expect(held.collect('victim', ...small(2, 3))?.toString()).toBe('012');
    // One session only holds so many, the newest ones
    expect(() => held.collect('attacker', ...small(1, 3, id(0)))).toThrow(/missing/);
    expect(held.collect('attacker', ...small(1, 3, id(99)))).toBeUndefined();
    // And so much
    const large = (index: number): [Part, string] => [{ id: ID, index, count: 3 }, toBase64(Buffer.alloc(PART_SIZE))];
    held.collect('attacker', ...large(0));
    held.keep('attacker', id(1), body);
    held.keep('attacker', id(2), body);
    expect(() => held.collect('attacker', ...large(1))).toThrow(/missing/);
    expect(held.next('attacker', id(1), 1)).toBeUndefined();
    expect(held.next('attacker', id(2), 1)).toBeDefined();
  });
});

describe('the size of a request', () => {
  const app = express();
  app.use(jsonBodies({ getAgentByApiKey: (key: string) => (key === 'k' ? { id: 'agent' } : undefined), isAdminKey: () => false, hasSession: () => false } as unknown as Parameters<typeof jsonBodies>[0], new StrangerMessages(1024 * 1024)));
  app.use((req, res) => { res.json({ length: (req.body as { text: string }).text.length }); });
  app.use((error: { status: number }, _req: express.Request, res: express.Response, next: express.NextFunction) => { void next; res.status(error.status).json({}); });

  it('may be larger for entries of encrypted projects, with valid credentials only', async () => {
    const large = JSON.stringify({ text: 'x'.repeat(13 * 1024 * 1024) });
    const send = async (path: string, key: string, text = large, method: 'post' | 'put' = 'post'): Promise<number> =>
      (await request(app)[method](path).set({ 'Content-Type': 'application/json', 'X-Api-Key': key }).send(text)).status;
    expect(await send('/api/e2e/projects', 'k')).toBe(200);
    expect(await send('/api/e2e/projects/abc/entries', 'k')).toBe(200);
    expect(await send('/api/e2e/restore/projects/abc/entries', 'k')).toBe(200);
    expect(await send('/api/e2e/projects/abc/entries', 'wrong')).toBe(413);
    expect(await send('/api/e2e/projects/abc/entries', 'k', large, 'put')).toBe(413);
    expect(await send('/api/projects/abc/tickets', 'k')).toBe(413);
    expect(await send('/api/projects/abc/tickets', 'k', '{"text":"x"}')).toBe(200);
    // Nobody else sends more than a sign-in
    const some = JSON.stringify({ text: 'x'.repeat(100 * 1024) });
    expect(await send('/api/projects/abc/tickets', 'k', some)).toBe(200);
    expect(await send('/api/projects/abc/tickets', 'wrong', some)).toBe(413);
    expect(await send('/api/auth/login', 'wrong', JSON.stringify({ text: 'x'.repeat(64 * 1024) }))).toBe(200);
  });
});
