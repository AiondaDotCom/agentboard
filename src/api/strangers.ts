import express, { type RequestHandler } from 'express';

/**
 * Whoever has not shown valid credentials yet. Anybody can be that, so they get little,
 * and nobody gets it at the expense of the others.
 */

/** Bytes of one request: enough for a sign-in, a pairing request and what an agent signs after a restore. */
export const STRANGER_BODY = 96 * 1024;
/** How long one of their messages may take. */
const PATIENCE = 30_000;

/** One customer usually has a whole /64 of IPv6 addresses. */
export function networkOf(address = ''): string {
  if (address.includes('.')) return address.slice(address.lastIndexOf(':') + 1);
  const [start = '', end] = address.split('::');
  const groups = start.split(':');
  if (end === undefined) return groups.slice(0, 4).join(':');
  const missing = 8 - groups.length - end.split(':').length;
  return [...groups, ...Array<string>(Math.max(missing, 0)).fill('0'), ...end.split(':')].slice(0, 4).join(':');
}

/** Who has to go when there are too many: of whoever holds the most, the oldest. */
export function firstToGo<T extends { readonly holder: string }>(items: Iterable<T>): T {
  const holders = [...Map.groupBy(items, ({ holder }) => holder).values()];
  return holders.reduce((most, each) => (each.length > most.length ? each : most))[0] as T;
}

interface Unfinished { readonly holder: string; readonly bytes: number; readonly drop: () => void }

/** Messages of strangers that have not arrived completely. Each counts with its largest size. */
export class StrangerMessages {
  private readonly unfinished = new Set<Unfinished>();

  /** @param most bytes of all together */
  constructor(private readonly most: number) {}

  /** `drop` ends it early. The caller says when it is complete. */
  hold(address: string | undefined, bytes: number, drop: () => void): () => void {
    const own: Unfinished = { holder: networkOf(address), bytes, drop: () => { release(); drop(); } };
    const timer = setTimeout(own.drop, PATIENCE);
    const release = (): void => {
      clearTimeout(timer);
      this.unfinished.delete(own);
    };
    this.unfinished.add(own);
    while (this.unfinished.size > 1 && [...this.unfinished].reduce((sum, each) => sum + each.bytes, 0) > this.most) firstToGo(this.unfinished).drop();
    return release;
  }

  parser(limit: number, bodies: (options: { limit: number }) => RequestHandler = express.json): RequestHandler {
    const parse = bodies({ limit });
    return (req, res, next) => {
      const release = this.hold(req.ip, limit, () => { req.socket.destroy(); });
      parse(req, res, (error) => {
        release();
        next(error);
      });
    };
  }
}
