import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { hashSecret } from '../credentials.js';
import { decrypt, deriveKey, encrypt, NONCE_LENGTH } from './cipher.js';
import { E2eError, fromBase64, hash, toBase64 } from './encoding.js';
import {
  decapsulate, encapsulate, generateKemPair, isSigned, keyId, parseKemPublicKeys, parsePublicKeys, sign,
  type Encapsulated, type KemPair, type KemPublicKeys, type KeyPair, type PublicKeys, type Signature,
} from './keys.js';

/**
 * Second encryption between client and server, below TLS. Whoever ends TLS on the
 * way (a CDN, a company proxy) sees neither keys nor paths nor content.
 */

const VERSION = 1;
const ALGORITHMS = 'x25519+mlkem1024/ed25519+mldsa65/hkdf-sha256/aes-256-gcm';
const RANDOM_LENGTH = 32;

export interface Hello {
  readonly v: number;
  readonly keys: KemPublicKeys;
  readonly random: string;
  /** Shows that the client has a credential, without saying which. Only for the limits, see `provenBy`. */
  readonly proof?: string;
  /** Belongs to the proof, so that nobody can use it again later. */
  readonly time?: number;
}

export interface HelloAnswer {
  readonly sessionId: string;
  readonly server: PublicKeys;
  readonly sent: Encapsulated;
  readonly random: string;
  readonly sig: Signature;
}

/** Requests and live messages never share a key. */
export type Channel = 'request' | 'live';
type Direction = 'to-server' | 'to-client';

/** A sealed message. `re` is the number of the request it answers. */
export interface Frame {
  readonly n: number;
  readonly re?: number;
  readonly ct: string;
}

// ---- Handshake ----

function transcriptOf(hello: Hello, { sessionId, server, sent, random }: Omit<HelloAnswer, 'sig'>): string {
  return hash('handshake-transcript', {
    v: VERSION, algorithms: ALGORITHMS, client: { ...hello.keys }, clientRandom: hello.random,
    sessionId, server: keyId(server), sent: { ...sent }, serverRandom: random,
  });
}

const helloHash = ({ keys, random, time }: Pick<Hello, 'keys' | 'random'> & { time: number }): string => hash('handshake-proof', { keys: { ...keys }, random, time });
const proofOf = (credentialHash: string, hello: string): string => createHmac('sha256', Buffer.from(credentialHash, 'hex')).update(hello, 'hex').digest('hex');

/**
 * Which of the hashed credentials the client has, if any. It is no sign-in: whoever ends
 * TLS on the way could send the same again. `ShownCredentials` notices that.
 */
export function provenBy(input: object, credentialHashes: () => readonly string[]): string | undefined {
  const { proof, ...hello } = input as Required<Hello>;
  let hashed: string;
  try {
    hashed = helloHash(hello);
  } catch {
    return undefined;
  }
  return credentialHashes().find((each) => proofOf(each, hashed) === proof);
}

/**
 * `finish` works once: a second session from the same answer would use the same keys
 * and numbers again. `expected` is the key id the person got on another way than
 * through this connection. With a `credential` the server takes the client also when
 * strangers have used up the limits.
 */
export function startHandshake(credential?: string, time = Date.now()): { hello: Hello; finish: (answer: unknown, expected: string) => Session } {
  let pair: KemPair | undefined = generateKemPair();
  const fresh = { keys: pair.publicKeys, random: toBase64(randomBytes(RANDOM_LENGTH)) };
  const hello: Hello = { v: VERSION, ...fresh, ...(credential === undefined ? {} : { time, proof: proofOf(hashSecret(credential), helloHash({ ...fresh, time })) }) };
  return {
    hello,
    finish: (answer, expected): Session => {
      if (pair === undefined) throw new E2eError('This connection was already opened or refused');
      const used = pair;
      pair = undefined;
      return finishHandshake(hello, used, (answer ?? {}) as HelloAnswer, expected);
    },
  };
}

/** The libraries have errors of their own for keys that have the right length but are none. */
function encapsulated(keys: KemPublicKeys): ReturnType<typeof encapsulate> {
  try {
    return encapsulate(keys);
  } catch (error) {
    throw new E2eError('Unusable public keys', { cause: error });
  }
}

export function answerHandshake(input: unknown, server: KeyPair): { answer: HelloAnswer; session: Session } {
  const { v, keys, random } = (input ?? {}) as Record<string, unknown>;
  if (v !== VERSION) throw new E2eError('Unknown version of the transport encryption');
  const hello: Hello = { v, keys: parseKemPublicKeys(keys), random: toBase64(fromBase64(random, RANDOM_LENGTH)) };
  const { secret, sent } = encapsulated(hello.keys);
  const unsigned = { sessionId: randomUUID(), server: server.publicKeys, sent, random: toBase64(randomBytes(RANDOM_LENGTH)) };
  const transcript = transcriptOf(hello, unsigned);
  return {
    answer: { ...unsigned, sig: sign('handshake', transcript, server.secretKeys) },
    session: new Session(unsigned.sessionId, transcript, secret, 'to-client'),
  };
}

function finishHandshake(hello: Hello, pair: KemPair, answer: HelloAnswer, expected: string): Session {
  const server = parsePublicKeys(answer.server);
  if (keyId(server) !== expected) throw new E2eError('This is not the server this client was set up with');
  const transcript = transcriptOf(hello, answer);
  if (!isSigned('handshake', transcript, answer.sig, server)) throw new E2eError('The server did not sign this connection');
  return new Session(answer.sessionId, transcript, decapsulate(answer.sent, pair), 'to-server');
}

// ---- Messages ----

const KIB = 1024;
/** Only these sizes are visible from outside. */
const STEPS = [1, 4, 16, 64, 256, 1024, 4096, 16_384].map((size) => size * KIB);
const LENGTH_BYTES = 4;
/** Bytes of content. Larger requests and answers travel in parts, see parts.ts. */
export const LARGEST_MESSAGE = 16_384 * KIB - LENGTH_BYTES;
/** The same before the server has seen valid credentials in this connection. */
export const LARGEST_FIRST_MESSAGE = 64 * KIB - LENGTH_BYTES;

function pad(content: Uint8Array): Buffer {
  const size = STEPS.find((step) => step >= content.length + LENGTH_BYTES);
  if (size === undefined) throw new E2eError('Message is too large');
  const padded = Buffer.alloc(size);
  padded.writeUInt32BE(content.length);
  padded.set(content, LENGTH_BYTES);
  return padded;
}

function unpad(padded: Buffer): Buffer {
  return padded.subarray(LENGTH_BYTES, LENGTH_BYTES + padded.readUInt32BE());
}

function nonceOf(n: number): Buffer {
  const nonce = Buffer.alloc(NONCE_LENGTH);
  nonce.writeBigUInt64BE(BigInt(n), NONCE_LENGTH - 8);
  return nonce;
}

/** Requests overtake each other, so numbers may arrive in any order, but only within this distance. */
const WINDOW = 1024;

class Numbers {
  private highest = 0;
  private readonly seen = new Set<number>();

  isNew(n: number): boolean {
    return n > this.highest - WINDOW && !this.seen.has(n);
  }

  add(n: number): void {
    this.seen.add(n);
    this.highest = Math.max(this.highest, n);
    for (const old of this.seen) if (old <= this.highest - WINDOW) this.seen.delete(old);
  }
}

/** The keys of one connection. They only ever exist in memory. */
export class Session {
  private readonly keys: Readonly<Record<`${Direction}/${Channel}`, Buffer>>;
  private readonly sent: Record<Channel, number> = { request: 0, live: 0 };
  private readonly received: Record<Channel, Numbers> = { request: new Numbers(), live: new Numbers() };
  private readonly incoming: Direction;

  constructor(readonly id: string, readonly transcript: string, secret: Uint8Array, private readonly outgoing: Direction) {
    const derive = (place: string): Buffer => deriveKey(secret, `transport/${place}`, Buffer.from(transcript, 'hex'));
    this.incoming = outgoing === 'to-server' ? 'to-client' : 'to-server';
    this.keys = {
      'to-server/request': derive('to-server/request'), 'to-client/request': derive('to-client/request'),
      'to-server/live': derive('to-server/live'), 'to-client/live': derive('to-client/live'),
    };
  }

  seal(channel: Channel, content: Uint8Array, re?: number): Frame {
    const n = ++this.sent[channel];
    const sealed = encrypt(this.keys[`${this.outgoing}/${channel}`], nonceOf(n), pad(content), 'transport', this.context(this.outgoing, channel, n, re));
    return { n, ...(re === undefined ? {} : { re }), ct: toBase64(sealed) };
  }

  /** Accepts every number once. With `re` only the answer to exactly that request. */
  open(channel: Channel, frame: unknown, re?: number): { n: number; content: Buffer } {
    const { n, re: answered, ct } = (frame ?? {}) as Record<string, unknown>;
    if (!Number.isSafeInteger(n) || (n as number) < 1) throw new E2eError('Malformed message');
    if (answered !== re) throw new E2eError('This message answers another request');
    const number = n as number;
    if (!this.received[channel].isNew(number)) throw new E2eError('This message has already arrived');
    const padded = decrypt(this.keys[`${this.incoming}/${channel}`], nonceOf(number), fromBase64(ct), 'transport', this.context(this.incoming, channel, number, re));
    // Only now: a forged message must not use up the number of the real one
    this.received[channel].add(number);
    return { n: number, content: unpad(padded) };
  }

  private context(direction: Direction, channel: Channel, n: number, re: number | undefined): Record<string, string | number | null> {
    return { session: this.id, direction, channel, n, re: re ?? null };
  }
}
