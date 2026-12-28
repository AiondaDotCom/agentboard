import type { RequestHandler } from 'express';

const HEADERS = ['x-forwarded-for', 'forwarded', 'x-real-ip', 'cf-connecting-ip'];

/**
 * Behind a proxy the server does not know, all clients have the same address and share its
 * limits. A server cannot find that out at the start, so it says so once when it happens.
 */
export function warnAboutProxy(): RequestHandler {
  let warned = false;
  return (req, _res, next) => {
    // Express only takes over the address from a proxy it trusts
    if (!warned && req.ip === req.socket.remoteAddress && HEADERS.some((name) => req.headers[name] !== undefined)) {
      warned = true;
      console.warn(`A request came through a proxy (${String(req.ip)}) that is not in TRUSTED_PROXIES. All clients behind it count as one address: a single one can use up the limit for new encrypted connections. `
        + 'If this is your proxy, start the server with TRUSTED_PROXIES set to its address or network. Otherwise somebody has only made up a header, and nothing has to be done.');
    }
    next();
  };
}
