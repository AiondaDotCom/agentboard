// The browser keeps the token of the board, and the token stays the same after a
// restart. So the plain address works in every tab, also as a bookmark. The file
// is readable for this user only, like the keys. The token never opens a locked board.
import { randomBytes } from 'node:crypto';
import type { Store } from './store.js';

const FILE = 'board-access.json';

export const freshToken = (): string => randomBytes(32).toString('base64url');

export function rememberedToken(store: Store): string {
  let saved: unknown;
  try { saved = store.read(FILE); } catch { /* Damaged: the browser gets a new one with the next address */ }
  const token = (saved as { token?: unknown } | null | undefined)?.token;
  if (typeof token === 'string' && /^[\w-]{43}$/.test(token)) return token;
  const fresh = freshToken();
  store.write(FILE, { token: fresh });
  return fresh;
}
