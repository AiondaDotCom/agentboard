import { E2eError } from '../e2e/encoding.js';
import { countParts, Joined, PART_SIZE, partOf, type Part } from '../e2e/parts.js';

/**
 * What large messages may take up in memory: `heldBytes` for all connections together, `sessionBytes`
 * for one of them. `requestBytes` holds the largest entry, 64 MiB of blocks and what is signed.
 */
export interface PartLimits { readonly requestBytes: number; readonly answerBytes: number; readonly heldBytes: number; readonly sessionBytes: number; readonly lifetime: number }
export const PART_LIMITS: PartLimits = { requestBytes: 72 * 1024 * 1024, answerBytes: 256 * 1024 * 1024, heldBytes: 512 * 1024 * 1024, sessionBytes: 320 * 1024 * 1024, lifetime: 5 * 60 * 1000 };

/** Messages of one connection. */
const MOST_HELD = 16;

interface Held { readonly session: string; bytes: number; readonly value: Joined | Buffer; timer: NodeJS.Timeout }

/**
 * Requests of which parts are still missing, and answers whose other parts nobody has
 * fetched yet. Only for connections with valid credentials.
 */
export class HeldParts {
  /** The oldest first. */
  private readonly held = new Map<string, Held>();

  constructor(private readonly limits: PartLimits) {}

  /** Most parts of one request. */
  get most(): number { return Math.ceil(this.limits.requestBytes / PART_SIZE); }

  /** The whole body once it is complete. */
  collect(session: string, part: Part, body: unknown): Buffer | undefined {
    const key = `${session}/to-server/${part.id}`;
    if (part.index === 0) this.hold(key, session, 0, new Joined(part.id, part.count));
    const held = this.touch(key);
    if (held === undefined) throw new E2eError('A part is missing');
    let whole: Buffer | undefined;
    try {
      whole = (held.value as Joined).add(part, body);
    } catch (error) {
      this.remove(key);
      throw error;
    }
    if (whole !== undefined) this.remove(key);
    else {
      // Only what has arrived counts: announcing much must not take room from others
      held.bytes += (body as Buffer).length;
      this.makeRoom(key, session);
    }
    return whole;
  }

  isTooLarge(answer: Buffer): boolean { return answer.length > this.limits.answerBytes; }

  keep(session: string, id: string, answer: Buffer): void {
    this.hold(`${session}/to-client/${id}`, session, answer.length, answer);
  }

  /** The last part ends it. */
  next(session: string, id: string, index: number): { part: Part; body: Buffer } | undefined {
    const key = `${session}/to-client/${id}`;
    const answer = this.touch(key)?.value as Buffer | undefined;
    if (answer === undefined) return undefined;
    const count = countParts(answer);
    if (index >= count - 1) this.remove(key);
    return index < count ? { part: { id, index, count }, body: partOf(answer, index) } : undefined;
  }

  private hold(key: string, session: string, bytes: number, value: Joined | Buffer): void {
    this.remove(key);
    this.held.set(key, { session, bytes, value, timer: this.timer(key) });
    this.makeRoom(key, session);
  }

  /** Instead of refusing `key`: whoever is left without its parts begins again. First the own ones, then those of whoever holds the most. */
  private makeRoom(key: string, session: string): void {
    const of = (owner: string): [string, Held][] => [...this.held].filter(([, each]) => each.session === owner);
    const sum = (all: readonly [string, Held][]): number => all.reduce((total, [, { bytes }]) => total + bytes, 0);
    const removeOldest = (owner: string): void => { this.remove((of(owner).find(([other]) => other !== key) as [string, Held])[0]); };
    while (of(session).length > MOST_HELD || (sum(of(session)) > this.limits.sessionBytes && of(session).length > 1)) removeOldest(session);
    while (sum([...this.held]) > this.limits.heldBytes && this.held.size > 1) {
      const others = new Set([...this.held].filter(([other]) => other !== key).map(([, each]) => each.session));
      removeOldest([...others].reduce((a, b) => (sum(of(b)) > sum(of(a)) ? b : a)));
    }
  }

  private touch(key: string): Held | undefined {
    const held = this.held.get(key);
    if (held === undefined) return undefined;
    clearTimeout(held.timer);
    held.timer = this.timer(key);
    return held;
  }

  private timer(key: string): NodeJS.Timeout { return setTimeout(() => { this.remove(key); }, this.limits.lifetime).unref(); }

  private remove(key: string): void {
    clearTimeout(this.held.get(key)?.timer);
    this.held.delete(key);
  }
}
