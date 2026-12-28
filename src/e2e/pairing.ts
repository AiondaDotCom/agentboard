import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { E2eError, encode, fromBase64, hash, toBase64 } from './encoding.js';
import { keyId, type PublicKeys } from './keys.js';

/** What the owner hands to an agent as one line of text. Valid once and briefly. */
export interface PairingCode {
  readonly server: string;
  /** Key ids, so that the agent does not have to trust the server. */
  readonly serverKey: string;
  readonly owner: string;
  readonly pairingId: string;
  readonly secret: string;
}

const NONCE_LENGTH = 32;
const PREFIX = 'ab1.';
const HEX_ID = /^[0-9a-f]{64}$/;

export function newPairingSecret(): string {
  return toBase64(randomBytes(32));
}

export function formatPairingCode({ server, serverKey, owner, pairingId, secret }: PairingCode): string {
  return PREFIX + Buffer.from(JSON.stringify([server, serverKey, owner, pairingId, secret])).toString('base64url');
}

export function parsePairingCode(code: string): PairingCode {
  let parts: unknown;
  try {
    if (!code.startsWith(PREFIX)) throw new Error();
    parts = JSON.parse(Buffer.from(code.slice(PREFIX.length), 'base64url').toString('utf8'));
  } catch {
    throw new E2eError('This is not a valid pairing code');
  }
  if (!Array.isArray(parts) || parts.length !== 5 || !parts.every((part) => typeof part === 'string')) throw new E2eError('This is not a valid pairing code');
  const [server, serverKey, owner, pairingId, secret] = parts as [string, string, string, string, string];
  if (!URL.canParse(server) || !['http:', 'https:'].includes(new URL(server).protocol)) throw new E2eError('Pairing code contains no valid server address');
  if (!HEX_ID.test(serverKey) || !HEX_ID.test(owner)) throw new E2eError('This is not a valid pairing code');
  fromBase64(secret, 32);
  return { server, serverKey, owner, pairingId, secret };
}

/** Proves that the request comes from someone who was given the code. */
export function pairingProof(secret: string, pairingId: string, agentKeys: PublicKeys, commitment: string): string {
  return createHmac('sha256', fromBase64(secret, 32))
    .update(encode('pairing-proof', { pairingId, agent: keyId(agentKeys), commitment })).digest('hex');
}

export function isPairingProof(proof: string, secret: string, pairingId: string, agentKeys: PublicKeys, commitment: string): boolean {
  const expected = Buffer.from(pairingProof(secret, pairingId, agentKeys, commitment));
  const given = Buffer.from(proof);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export function newPairingNonce(): string {
  return toBase64(randomBytes(NONCE_LENGTH));
}

/** The agent commits to its keys and nonce first, so nobody can search for a matching number. */
export function pairingCommitment(pairingId: string, agentKeys: PublicKeys, agentNonce: string): string {
  return hash('pairing-commitment', { pairingId, agent: keyId(agentKeys), nonce: fromBase64(agentNonce, NONCE_LENGTH) });
}

/** Six digits both sides show. The caller checks the commitment before showing it. */
export function pairingNumber(pairingId: string, agentKeys: PublicKeys, owner: string, agentNonce: string, ownerNonce: string): string {
  const digest = createHash('sha256').update(encode('pairing-number', {
    pairingId, agent: keyId(agentKeys), owner,
    agentNonce: fromBase64(agentNonce, NONCE_LENGTH), ownerNonce: fromBase64(ownerNonce, NONCE_LENGTH),
  })).digest();
  return String(digest.readUIntBE(0, 6) % 1_000_000).padStart(6, '0');
}
