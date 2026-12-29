import { fingerprint, keyId, parsePublicKeys, type PublicKeys } from '../../src/e2e/keys.js';
import { formerOwners } from '../../src/e2e/owner-change.js';
import { Api } from './api.js';
import type { Store } from './store.js';

/**
 * Only the person decides whether these keys come next: whoever has them can sign
 * that any other key came before. Returns the former ones.
 */
export async function confirmOwner(known: PublicKeys, owner: PublicKeys, line: unknown, askFingerprint: () => Promise<string>): Promise<PublicKeys[]> {
  const former = formerOwners(owner, line);
  if (!former.some((keys) => keyId(keys) === keyId(known))) throw new Error('The new keys do not follow the owner this agent knows. Do not trust them, and ask the owner');
  const typed = (await askFingerprint()).replace(/\s/g, '').toLowerCase();
  if (typed !== fingerprint(owner).replace(/\s/g, '').toLowerCase()) throw new Error('This is not the fingerprint of the keys the server names. Nothing was changed. Compare it with the new sheet of the owner');
  return former;
}

/**
 * The owner has new keys, and a person confirms them for this agent. The
 * fingerprint is never shown here, only compared: it has to come from the owner,
 * not from the server. There is no tool for this, an AI could be talked into it.
 */
export async function replaceOwner(store: Store, askFingerprint: () => Promise<string>): Promise<PublicKeys> {
  const identity = store.requireIdentity();
  const { keys, line } = await Api.of(identity, store).call<{ keys: unknown; line?: unknown }>('GET', '/owner');
  const owner = parsePublicKeys(keys);
  if (keyId(owner) === keyId(identity.owner)) throw new Error('The server names the owner this agent knows already. Nothing to do');
  const former = await confirmOwner(identity.owner, owner, line, askFingerprint);
  // Read again: the question can stay open for long
  store.saveIdentity({ ...store.requireIdentity(), owner, former });
  return owner;
}
