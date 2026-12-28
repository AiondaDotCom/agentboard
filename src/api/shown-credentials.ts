import { provenBy, type Hello } from '../e2e/transport.js';

/** For the clock of a client. */
const MAX_DIFFERENCE = 5 * 60_000;
/** Minutes a proof can be repeated: its time may lie as far ahead as behind. */
const MINUTES = 2 * MAX_DIFFERENCE / 60_000;

/**
 * Which credential a client shows with its first message. Each proof counts once: whoever
 * has seen it on the way must not use up the limits of the client with repetitions.
 */
export class ShownCredentials {
  private readonly seen = new Map<string, { readonly credential: string; readonly until: number }>();
  /** Nobody knows which earlier proofs were used before a restart. */
  private readonly since: number;

  /** @param perMinute proofs of one credential to remember, on average */
  constructor(private readonly credentials: () => readonly string[], private readonly perMinute: number, private readonly now: () => number) {
    this.since = now();
  }

  /** Its hash. Nothing for strangers, repetitions and clients with a wrong clock: they all share the usual limits. */
  of(input: object): string | undefined {
    const { proof, time } = input as Partial<Hello>;
    const now = this.now();
    if (typeof proof !== 'string' || typeof time !== 'number' || time < this.since || Math.abs(now - time) > MAX_DIFFERENCE || this.seen.has(proof)) return undefined;
    const credential = provenBy(input, this.credentials);
    if (credential === undefined) return undefined;
    for (const [old, { until }] of this.seen) if (until < now) this.seen.delete(old);
    if ([...this.seen.values()].filter((each) => each.credential === credential).length >= this.perMinute * MINUTES) return undefined;
    this.seen.set(proof, { credential, until: time + MAX_DIFFERENCE });
    return credential;
  }
}
