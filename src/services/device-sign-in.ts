import { randomBytes } from 'node:crypto';
import { hashSecret } from '../credentials.js';
import type { AgentboardDB } from '../db/database.js';
import { isSigned, keyId, type PublicKeys, type Signature } from '../e2e/keys.js';
import type { AgentPublic } from '../types.js';
import { ConflictError, ForbiddenError, ValidationError } from './errors.js';

/** The connection a sign-in arrives in. The server knows both itself, the client signs them. */
export interface SignInSession { readonly id: string; readonly transcript: string }

/** A copy of the agent seems to exist. Only the owner can let it in again. */
export class BlockedError extends ForbiddenError {
  override readonly code = 'agent_blocked';
}

interface SignedIn { readonly agentId: string; readonly device: string; readonly token: string; readonly expires: number; used: boolean }

/** As long as a connection can live. */
const LIFETIME = 60 * 60 * 1000;
const MAX_UNANSWERED = 500;
/** For the clock of a client. */
const MAX_DIFFERENCE = 5 * 60 * 1000;
const SECRET = /^[A-Za-z0-9+/=]{44}$/;

/**
 * Agents with agentboard-client show their API key together with a signature of
 * their key pair. Each sign-in also replaces a random value: if two computers
 * use the same files, one of them has an old value, and the agent is blocked.
 */
export class DeviceSignInService {
  private readonly bySession = new Map<string, SignedIn>();
  private readonly byToken = new Map<string, string>();
  /** Connections whose sign-in never got an answer. It must not count if it arrives late. */
  private readonly refused = new Map<string, number>();

  constructor(
    private readonly db: AgentboardDB,
    private readonly onBlocked: (agentId: string, detail: string) => void,
    private readonly now: () => number = Date.now,
  ) {}

  /** From now on the API key alone is refused everywhere. */
  approve(agentId: string, keys: PublicKeys): void {
    this.endAll(agentId);
    this.db.devices.approve(agentId, JSON.stringify(keys));
  }

  /**
   * The first access value, for the approved key pair only. Can be repeated if the
   * answer was lost, but once the agent has signed in, only a copy would ask again.
   */
  start(agentId: string, keys: PublicKeys): string {
    const row = this.db.devices.get(agentId);
    if (row?.blockedAt !== null || keyId(JSON.parse(row.keys) as PublicKeys) !== keyId(keys)) throw new ForbiddenError('This approval no longer counts. Ask the owner for a new code');
    if (row.sessionId !== null) this.blockCopy(agentId, 'The pairing code was used again');
    const access = randomBytes(32).toString('base64');
    this.db.devices.start(agentId, hashSecret(access));
    return access;
  }

  /**
   * The owner says that the computer of a blocked agent was restored from a backup,
   * after comparing its fingerprint again. The key pair stays, the access value starts anew.
   */
  unblock(agentId: string, input: unknown, owner: PublicKeys): void {
    const { signature } = (input ?? {}) as { signature?: Signature };
    const found = this.blocked(agentId);
    if (found === undefined) throw new ConflictError('This agent is not blocked');
    const { keys, blockedAt } = found;
    // The time makes sure that it does not count for a later block
    if (!isSigned('agent-unblock', { agentId, agent: keyId(keys), blockedAt }, signature as Signature, owner)) throw new ForbiddenError('The owner has not signed this');
    this.approve(agentId, keys);
  }

  /** Blocked agents with everything the owner compares and signs. */
  blocked(agentId: string): { keys: PublicKeys; blockedAt: string } | undefined {
    const row = this.db.devices.get(agentId);
    return typeof row?.blockedAt === 'string' ? { keys: JSON.parse(row.keys) as PublicKeys, blockedAt: row.blockedAt } : undefined;
  }

  /** The new access value after `unblock`, for the key pair that was compared. */
  restart(agentId: string, input: unknown): { access: string } {
    const { apiKey, time, signature } = (input ?? {}) as { apiKey?: unknown; time?: unknown; signature?: Signature };
    if (typeof apiKey !== 'string' || typeof time !== 'number' || Math.abs(this.now() - time) > MAX_DIFFERENCE) throw new ValidationError('Malformed request, or the clock of this computer is wrong');
    const row = this.db.devices.get(agentId);
    const keys = row === undefined ? undefined : JSON.parse(row.keys) as PublicKeys;
    if (keys === undefined || this.db.getAgentByApiKey(apiKey)?.id !== agentId || !isSigned('access-restart', { agentId, apiKey, time }, signature as Signature, keys)) throw new ForbiddenError('This agent is not set up for the client, or was removed. Ask the owner for a new code');
    if (row?.sessionId !== null || row.blockedAt !== null) throw new ForbiddenError('The owner has not let this agent in again');
    return { access: this.start(agentId, keys) };
  }

  remove(agentId: string): void {
    this.endAll(agentId);
    this.db.devices.remove(agentId);
  }

  needsSignIn(agentId: string): boolean {
    return this.db.devices.get(agentId) !== undefined;
  }

  /** The agent of a connection that has signed in, by the token only the server knows. */
  agentOf(token: string): AgentPublic | undefined {
    const sessionId = this.byToken.get(token);
    if (sessionId === undefined) return undefined;
    const signedIn = this.bySession.get(sessionId) as SignedIn;
    const agent = this.db.getAgentById(signedIn.agentId);
    // The command on the server changes the database without this process
    const row = this.db.devices.get(signedIn.agentId);
    if (signedIn.expires <= this.now() || agent?.deactivatedAt !== null || row?.blockedAt !== null || keyId(JSON.parse(row.keys) as PublicKeys) !== signedIn.device) return undefined;
    if (!signedIn.used) {
      signedIn.used = true;
      this.db.devices.markUsed(signedIn.agentId, sessionId);
    }
    return agent;
  }

  signIn(session: SignInSession, input: unknown): { version: number; token: string } {
    const { agentId, apiKey, current, next, version, unanswered, signature } = (input ?? {}) as Record<string, unknown>;
    if (typeof agentId !== 'string' || typeof apiKey !== 'string' || ![current, next].every((value) => typeof value === 'string' && SECRET.test(value)) || !Number.isSafeInteger(version)
      || !Array.isArray(unanswered) || unanswered.length > MAX_UNANSWERED || !unanswered.every((id): id is string => typeof id === 'string' && id.length <= 36)) throw new ValidationError('Malformed sign-in');
    const row = this.db.devices.get(agentId);
    if (row === undefined || this.db.getAgentByApiKey(apiKey)?.id !== agentId) throw new ForbiddenError('This agent is not set up for the client, or was removed. Ask the owner for a new code');
    const signed = { transcript: session.transcript, session: session.id, agentId, apiKey, current: current as string, next: next as string, version: version as number, unanswered: unanswered };
    if (!isSigned('sign-in', signed, signature as Signature, JSON.parse(row.keys) as PublicKeys)) throw new ForbiddenError('The sign-in is not signed by this agent');

    this.forgetExpired();
    for (const id of unanswered) this.refuse(id, agentId);
    if (this.refused.has(session.id) || this.bySession.has(session.id)) throw new ConflictError('This connection was already given up or used');
    if (row.blockedAt !== null) throw new BlockedError(`This agent has been blocked since ${row.blockedAt}. The owner has to remove it and set it up again`);

    const [currentHash, nextHash] = [hashSecret(current as string), hashSecret(next as string)];
    if (version === row.version && this.db.devices.advance(agentId, currentHash, nextHash, session.id)) return { version: row.version + 1, token: this.enter(session.id, row.agentId, row.keys) };
    // The answer was lost and nothing has happened since
    const isRepeated = version === row.version - 1 && row.previousHash === currentHash && row.currentHash === nextHash && row.used === 0;
    if (!isRepeated) {
      this.blockCopy(agentId, `The computer has version ${String(version)}, the server ${String(row.version)}`);
    }
    this.end(row.sessionId as string);
    this.db.devices.setSession(agentId, session.id);
    return { version: row.version, token: this.enter(session.id, row.agentId, row.keys) };
  }

  private blockCopy(agentId: string, reason: string): never {
    this.db.devices.block(agentId);
    this.endAll(agentId);
    this.onBlocked(agentId, reason);
    throw new BlockedError(`There seem to be two copies of this agent, or its computer was restored from a backup. It is blocked now. ${reason}. If the owner has restored it, the owner can let it in again. Otherwise the owner has to remove it and set it up again`);
  }

  private enter(sessionId: string, agentId: string, keys: string): string {
    const token = `session-${randomBytes(32).toString('base64url')}`;
    this.bySession.set(sessionId, { agentId, device: keyId(JSON.parse(keys) as PublicKeys), token, expires: this.now() + LIFETIME, used: false });
    this.byToken.set(token, sessionId);
    return token;
  }

  /** The list is signed, but the ids in it are only claims: connections of others stay. */
  private refuse(sessionId: string, agentId: string): void {
    const signedIn = this.bySession.get(sessionId);
    if (signedIn !== undefined && signedIn.agentId !== agentId) return;
    this.end(sessionId);
    this.refused.set(sessionId, this.now() + LIFETIME);
  }

  private end(sessionId: string): void {
    const signedIn = this.bySession.get(sessionId);
    if (signedIn === undefined) return;
    this.byToken.delete(signedIn.token);
    this.bySession.delete(sessionId);
  }

  private endAll(agentId: string): void {
    for (const [id, signedIn] of this.bySession) if (signedIn.agentId === agentId) this.end(id);
  }

  private forgetExpired(): void {
    for (const [id, { expires }] of this.bySession) if (expires <= this.now()) this.end(id);
    for (const [id, expires] of this.refused) if (expires <= this.now()) this.refused.delete(id);
  }
}
