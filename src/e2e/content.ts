import { fileHashOf } from './attachments.js';
import type { ChangeContent } from './board.js';
import { openingHash, type ChainChange, type ChainEntry } from './chain.js';
import { envelopeHash } from './envelope.js';
import { memberListHash } from './membership.js';

/** Whether this is what was signed. Who signed it is checked with the history. */
export function isContentOf(entry: ChainEntry, index: number, { sealed = {}, plain = {}, list }: ChangeContent): boolean {
  const { kind, objectId, sealed: hashes = {}, plain: commitments = {} } = entry.changes[index] as ChainChange;
  if (kind === 'members.update') return list !== undefined && memberListHash(list) === hashes['list'];
  const file = fileHashOf(entry.changes[index] as ChainChange);
  const texts = Object.entries(hashes).filter(([, hash]) => hash !== file);
  return texts.length === Object.keys(sealed).length && texts.every(([field, hash]) => sealed[field] !== undefined && envelopeHash(sealed[field]) === hash)
    && Object.keys(commitments).length === Object.keys(plain).length
    && Object.entries(commitments).every(([field, hash]) => plain[field] !== undefined && openingHash(plain[field], { projectId: entry.projectId, objectId, field }) === hash);
}
