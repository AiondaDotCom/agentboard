import { randomBytes } from 'node:crypto';
import { sign } from '../../src/e2e/keys.js';
import { ServerError, type SignIn } from './connection.js';
import type { Identity, Store } from './store.js';

/** The access value and what is known about its last change. */
interface Access {
  readonly version: number;
  readonly current: string;
  /** Sent, but not confirmed yet. */
  readonly next?: string;
  /** Connections whose sign-in got no answer, with their time. */
  readonly unanswered: readonly (readonly [string, number])[];
  readonly blocked?: string;
}

const ACCESS_FILE = 'access.json';
/** Connections end after an hour, so older ones do no harm any more. */
const HOUR = 60 * 60 * 1000;
const MAX_UNANSWERED = 500;

export function startAccess(store: Store, access: string): void {
  store.write(ACCESS_FILE, { version: 1, current: access, unanswered: [] } satisfies Access);
}

/**
 * Signs in each new connection with the key pair of this agent. The access value
 * changes every time. All programs on this computer share it, one after another:
 * the lock is held from reading it until the answer is saved.
 */
export function signInWith(store: Store, { agentId, credential, keys }: Identity): SignIn {
  return (session, send) => store.exclusively(ACCESS_FILE, async (isStillMine) => {
    const stored = store.read(ACCESS_FILE) as Access | undefined;
    if (stored === undefined) throw new Error('This computer was set up with an older version. Ask the owner for a new code');
    if (stored.blocked !== undefined) throw new ServerError(403, stored.blocked, 'agent_blocked');
    const { version, current, next = randomBytes(32).toString('base64') } = stored;
    const earlier = stored.unanswered.filter(([, time]) => time > Date.now() - HOUR).slice(1 - MAX_UNANSWERED);
    // First on the disk: whatever happens now, the same values can be sent again
    store.write(ACCESS_FILE, { version, current, next, unanswered: [...earlier, [session.id, Date.now()]] } satisfies Access);

    const values = { agentId: agentId as string, apiKey: credential, current, next, version, unanswered: earlier.map(([id]) => id) };
    const signature = sign('sign-in', { ...values, transcript: session.transcript, session: session.id }, keys.secretKeys);
    const { status, body } = await send({ method: 'POST', path: '/api/e2e/sign-in', headers: {}, body: JSON.stringify({ ...values, signature }) });
    if (!isStillMine()) throw new Error('Another program has signed in in the meantime. Try again');
    const answer = JSON.parse(body) as { version?: number; error?: string; code?: string };
    if (status === 200) {
      store.write(ACCESS_FILE, { version: answer.version as number, current: next, unanswered: [] } satisfies Access);
      return;
    }
    const message = answer.error ?? `no reason, status ${String(status)}`;
    // Trying again would not help, and only the owner can find out which copy is the real one
    if (answer.code === 'agent_blocked') store.write(ACCESS_FILE, { version, current, next, unanswered: [], blocked: message } satisfies Access);
    throw new ServerError(status, message, answer.code);
  });
}
