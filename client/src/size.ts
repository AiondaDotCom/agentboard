import { MAX_BLOCKS } from '../../src/e2e/block.js';
import { BoardRuleError } from '../../src/e2e/board.js';
import type { PackedChange } from '../../src/e2e/payload.js';
import { blocksFor, bytesOf } from '../../src/e2e/size.js';

/** Texts of one call, as in projects without encryption. */
export const MAX_TEXT = 12 * 1024 * 1024;

/** Before anything is encrypted. `isLimited`: texts somebody sends in one call. */
export function checkSize(changes: readonly PackedChange[], isLimited: boolean, isState: boolean): void {
  const sizes = changes.map(({ content, file }) => [content === undefined ? null : bytesOf(content), file?.length ?? null]);
  const texts = changes.flatMap(({ content }) => Object.values(content ?? {})).filter((value) => typeof value === 'string');
  if (isLimited && texts.reduce((sum, text) => sum + Buffer.byteLength(text), 0) > MAX_TEXT) throw new BoardRuleError('invalid', 'One change can have at most 12 MB of text. Split it up');
  const content = sizes.flat().reduce<number>((sum, bytes) => sum + (bytes === null ? 0 : blocksFor(bytes)), 0);
  if (content + blocksFor(changes.reduce((sum, { head }) => sum + bytesOf(head), 0)) <= MAX_BLOCKS) return;
  throw new BoardRuleError('invalid', isState ? 'The board is too large to be written down in one entry, so this cannot be finished. Bring its tickets into new projects' : 'This change is too large for one entry. Split it up');
}
