import { entryHash, type Entry } from '../../src/e2e/entry.js';
import { keyId, type PublicKeys } from '../../src/e2e/keys.js';

/** One decision that is signed with a former owner key only, as a person sees it. */
export interface DisputedView {
  readonly hash: string; readonly time: string;
  /** What it deletes for good. */
  readonly project: boolean;
  readonly tickets: readonly { readonly id: string; readonly title: string }[];
  /** It ended a restore: whatever others had after `until` does not count any more. */
  readonly closing: { readonly until: string } | null;
}

/** Orders to delete something for good. */
export const isRemoving = ({ admin }: Entry): boolean => admin?.remove !== undefined || admin?.project?.step === 'purge';

/**
 * Whoever has a former key could have written these: they delete for good, or make
 * every client put changes aside. Behind the change to the current one they count.
 * The entries have to be checked already, so the author is the one who signed.
 */
export function disputedOf(entries: readonly Entry[], owner: PublicKeys): Entry[] {
  const current = keyId(owner);
  if (entries.some(({ author }) => author === current)) return [];
  return entries.filter((entry) => isRemoving(entry) || entry.admin?.close !== undefined);
}

/** `ticketsOf`: only the encrypted part says which tickets such an entry is about. */
export function disputedViews(entries: readonly Entry[], owner: PublicKeys, ticketsOf: (entry: Entry) => Iterable<string>, nameOf: (ticketId: string) => string): DisputedView[] {
  const timeOf = (time = 0): string => new Date(time).toISOString();
  return disputedOf(entries, owner).map((entry) => ({
    hash: entryHash(entry), time: timeOf(entry.time), project: entry.admin?.project?.step === 'purge', tickets: [...ticketsOf(entry)].map((id) => ({ id, title: nameOf(id) })),
    closing: entry.admin?.close === undefined ? null : { until: timeOf(entries[entry.seq - 2]?.time) },
  }));
}
