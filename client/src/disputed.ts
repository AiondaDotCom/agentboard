import { entryHash, type ChainEntry } from '../../src/e2e/chain.js';
import { keyId, type PublicKeys } from '../../src/e2e/keys.js';
import { closingOf, purgedBy } from '../../src/e2e/restore.js';

/** One decision that is signed with a former owner key only, as a person sees it. */
export interface DisputedView {
  readonly hash: string; readonly time: string;
  /** What it deletes for good. */
  readonly project: boolean;
  readonly tickets: readonly { readonly id: string; readonly title: string }[];
  /** It ended a restore: whatever others had after `until` does not count any more. */
  readonly closing: { readonly until: string } | null;
}

/**
 * Whoever has a former key could have written these: they delete for good, or make
 * every client put changes aside. Behind the change to the current one they count.
 * The entries have to be checked already, so the author is the one who signed.
 */
export function disputedOf(entries: readonly ChainEntry[], owner: PublicKeys): ChainEntry[] {
  const current = keyId(owner);
  if (entries.some(({ author }) => author === current)) return [];
  return entries.filter((entry) => { const { tickets, project } = purgedBy(entry); return project || tickets.size > 0 || closingOf(entry) !== undefined; });
}

export function disputedViews(entries: readonly ChainEntry[], owner: PublicKeys, nameOf: (ticketId: string) => string): DisputedView[] {
  const timeOf = (time = 0): string => new Date(time).toISOString();
  return disputedOf(entries, owner).map((entry) => {
    const { tickets, project } = purgedBy(entry);
    return {
      hash: entryHash(entry), time: timeOf(entry.time), project, tickets: [...tickets].map((id) => ({ id, title: nameOf(id) })),
      closing: closingOf(entry) === undefined ? null : { until: timeOf(entries[entry.seq - 2]?.time) },
    };
  });
}
