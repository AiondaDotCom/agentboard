import { sign } from '../../src/e2e/keys.js';
import { startAccess } from './access.js';
import { Api } from './api.js';
import { Past } from './past.js';
import type { ChangeView } from './reading.js';
import type { Store } from './store.js';

/**
 * The computer of this agent was restored from a backup, and the owner has let it
 * in again. The key pair stays, the access value starts anew.
 */
export async function renewAccess(store: Store): Promise<void> {
  const { role, server, serverKey, agentId, credential, keys } = store.requireIdentity();
  if (role !== 'agent' || agentId === null) throw new Error('Only for an agent');
  const time = Date.now();
  const signature = sign('access-restart', { agentId, apiKey: credential, time }, keys.secretKeys);
  const { access } = await new Api(server, serverKey, {}, credential).call<{ access: string }>('POST', `/agents/${agentId}/access`, { apiKey: credential, time, signature });
  await store.exclusively('access.json', () => { startAccess(store, access); return Promise.resolve(); });
}

/**
 * This client was told about entries it never got, and the owner has accepted a
 * state without them. A person types what the owner sees. Nothing is shown here
 * to copy, because it would come from the server.
 */
export async function confirmRestore(store: Store, projectId: string, ask: (question: string) => Promise<string>): Promise<void> {
  const identity = store.requireIdentity();
  const past = new Past(projectId, Api.of(identity, store), store, identity);
  if (!store.projectIds().includes(projectId) && !past.isNamed) throw new Error('This computer has no copy of this project');
  const seq = Number(await ask('Number of the accepted entry, as the owner sees it: '));
  const hash = (await ask('Its hash, as the owner sees it: ')).replace(/\s/g, '').toLowerCase();
  if (!Number.isSafeInteger(seq) || seq < 1 || !/^[0-9a-f]{64}$/.test(hash)) throw new Error('A number and a hash of 64 characters are needed. Nothing was changed');
  past.confirm({ seq, hash });
}

/** Changes the owner has decided against, by project. */
export function lostChanges(store: Store, only?: string): { projectId: string; changes: ChangeView[] }[] {
  const identity = store.requireIdentity();
  return store.projectIds().filter((id) => only === undefined || id === only).map((id) => ({ projectId: id, changes: new Past(id, Api.of(identity, store), store, identity).lostChanges() })).filter(({ changes }) => changes.length > 0);
}
