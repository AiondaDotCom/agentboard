// ---------------------------------------------------------------------------
// Authentication middleware
// ---------------------------------------------------------------------------

import type { Request, Response, NextFunction } from 'express';
import type { IncomingHttpHeaders } from 'node:http';

/**
 * Minimal interface so both AgentboardDB and BoardService can be used.
 */
export interface AuthProvider {
  getAgentByApiKey(apiKey: string): { id: string } | undefined;
  isAdminKey(key: string): boolean;
}

export interface AuthenticatedRequest extends Request {
  agentId?: string;
}

/**
 * Validates X-Api-Key header against registered agents.
 * Sets req.agentId on success.
 */
export function createAuthMiddleware(provider: AuthProvider): (req: AuthenticatedRequest, res: Response, next: NextFunction) => void {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    const apiKey = req.headers['x-api-key'];
    if (typeof apiKey !== 'string' || apiKey.length === 0) {
      res.status(401).json({ error: 'Missing X-Api-Key header' });
      return;
    }
    const agent = provider.getAgentByApiKey(apiKey);
    if (!agent) {
      res.status(403).json({ error: 'Invalid API key' });
      return;
    }
    req.agentId = agent.id;
    next();
  };
}

/** Admin auth middleware: requires the admin key itself, not just a session. */
export function createAdminAuthMiddleware(provider: AuthProvider): (req: Request, res: Response, next: NextFunction) => void {
  return (req: Request, res: Response, next: NextFunction): void => {
    const key = req.headers['x-admin-key'];
    if (typeof key !== 'string' || key.length === 0) {
      res.status(401).json({ error: 'Missing X-Admin-Key header' });
      return;
    }
    if (!provider.isAdminKey(key)) {
      res.status(403).json({ error: 'Invalid admin key' });
      return;
    }
    next();
  };
}

/** Name of the human browser session cookie set by POST /api/auth/login. */
export const SESSION_COOKIE = 'agentboard_session';

/** Parse a Cookie header into a name → value map. */
export function parseCookies(header: string | undefined): Record<string, string> {
  if (header === undefined || header === '') return {};
  return Object.fromEntries(
    header.split(';').map((c): [string, string] => {
      // split() always yields at least one element, so the default never applies
      const [key = '', ...rest] = c.trim().split('=');
      return [key, rest.join('=')];
    }),
  );
}

export interface ApiGateProvider extends AuthProvider {
  hasSession(token: string): boolean;
}

/**
 * True if the request carries ANY valid credential: a human browser session
 * cookie, a registered agent key (X-Api-Key) or the admin key (X-Admin-Key).
 */
export function hasValidCredential(
  provider: ApiGateProvider,
  headers: { cookie?: string | undefined; 'x-api-key'?: string | string[] | undefined; 'x-admin-key'?: string | string[] | undefined },
): boolean {
  const token = parseCookies(headers.cookie)[SESSION_COOKIE];
  if (token !== undefined && token !== '' && provider.hasSession(token)) return true;
  const apiKey = headers['x-api-key'];
  if (typeof apiKey === 'string' && apiKey !== '' && provider.getAgentByApiKey(apiKey) !== undefined) return true;
  const adminKey = headers['x-admin-key'];
  return typeof adminKey === 'string' && adminKey !== '' && provider.isAdminKey(adminKey);
}

/**
 * True if a browser sends this for another website. Over plain http browsers
 * leave out Sec-Fetch-Site, then the origin must name this server. Other
 * clients send neither.
 */
export function isForeignOrigin(headers: IncomingHttpHeaders): boolean {
  const site = headers['sec-fetch-site'];
  if (site !== undefined) return site !== 'same-origin' && site !== 'none';
  const { origin, host } = headers;
  return origin !== undefined && !(URL.canParse(origin) && new URL(origin).host === host);
}

function isForeignSite(req: Request): boolean {
  return req.method !== 'GET' && isForeignOrigin(req.headers);
}

/** Like hasValidCredential, but other websites cannot use the cookie of a signed-in person. */
export function mayOpenSocket(provider: ApiGateProvider, headers: IncomingHttpHeaders): boolean {
  return hasValidCredential(provider, isForeignOrigin(headers) ? { ...headers, cookie: undefined } : headers);
}

/** For a connection that stays open: a signed-in person or the admin key. Whoever sends an agent key counts as that agent. */
export function isPerson(provider: ApiGateProvider, headers: IncomingHttpHeaders): boolean {
  return headers['x-api-key'] === undefined && hasValidCredential(provider, headers);
}

function sessionOf(provider: ApiGateProvider, req: Request): boolean {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  return token !== undefined && token !== '' && provider.hasSession(token);
}

/** For people: a browser session of the board itself, or the admin key. */
export function createPersonAuthMiddleware(provider: ApiGateProvider): (req: Request, res: Response, next: NextFunction) => void {
  return (req: Request, res: Response, next: NextFunction): void => {
    const adminKey = req.headers['x-admin-key'];
    if (typeof adminKey === 'string' && provider.isAdminKey(adminKey)) {
      next();
      return;
    }
    if (!sessionOf(provider, req)) {
      const anonymous = adminKey === undefined && req.headers['x-api-key'] === undefined;
      res.status(anonymous ? 401 : 403).json({ error: 'Only a signed-in person can do this' });
      return;
    }
    if (isForeignSite(req)) {
      res.status(403).json({ error: 'Cross-site action refused' });
      return;
    }
    next();
  };
}

/** For actions open to agents and people. Sets req.agentId if an agent acts. */
export function createActorAuthMiddleware(provider: ApiGateProvider): (req: AuthenticatedRequest, res: Response, next: NextFunction) => void {
  const agent = createAuthMiddleware(provider);
  const person = createPersonAuthMiddleware(provider);
  return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    if (req.headers['x-api-key'] !== undefined) agent(req, res, next);
    else person(req, res, next);
  };
}

/**
 * Gate for the whole REST API: nothing under /api is public. Individual routes
 * may still demand a specific credential (agent key, admin key, session).
 * An agent key identifies its agent (req.agentId) on every route, so that a change
 * through a route shared with humans is not logged as a human's.
 */
export function createApiGateMiddleware(provider: ApiGateProvider): (req: Request, res: Response, next: NextFunction) => void {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    // Pages of other websites cannot add these headers, so only the cookie is at risk
    const headers = isForeignSite(req) ? { ...req.headers, cookie: undefined } : req.headers;
    if (hasValidCredential(provider, headers)) {
      const apiKey = headers['x-api-key'];
      const agent = typeof apiKey === 'string' ? provider.getAgentByApiKey(apiKey) : undefined;
      if (agent) req.agentId = agent.id;
      next();
      return;
    }
    res.status(401).json({ error: 'Unauthorized: log in, or send X-Api-Key (agent) or X-Admin-Key (admin)' });
  };
}
