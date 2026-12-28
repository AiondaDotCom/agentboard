// ---------------------------------------------------------------------------
// Authentication middleware
// ---------------------------------------------------------------------------

import type { Request, Response, NextFunction } from 'express';

/**
 * Minimal interface so both AgentboardDB and BoardService can be used.
 */
export interface AuthProvider {
  getAgentByApiKey(apiKey: string): { id: string } | undefined;
  getOrCreateAdminKey(): string;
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

/**
 * Admin auth middleware. Accepts either a static key string or an AuthProvider
 * (reads the key dynamically so key rotation works immediately).
 */
export function createAdminAuthMiddleware(keyOrProvider: string | AuthProvider): (req: Request, res: Response, next: NextFunction) => void {
  return (req: Request, res: Response, next: NextFunction): void => {
    const key = req.headers['x-admin-key'];
    if (typeof key !== 'string' || key.length === 0) {
      res.status(401).json({ error: 'Missing X-Admin-Key header' });
      return;
    }

    const expected = typeof keyOrProvider === 'string'
      ? keyOrProvider
      : keyOrProvider.getOrCreateAdminKey();

    if (key !== expected) {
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
  return typeof adminKey === 'string' && adminKey !== '' && adminKey === provider.getOrCreateAdminKey();
}

/**
 * Gate for the whole REST API: nothing under /api is public. Individual routes
 * may still demand a specific credential (agent key, admin key, session).
 * An agent key identifies its agent (req.agentId) on every route, so that a change
 * through a route shared with humans is not logged as a human's.
 */
export function createApiGateMiddleware(provider: ApiGateProvider): (req: Request, res: Response, next: NextFunction) => void {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    if (hasValidCredential(provider, req.headers)) {
      const apiKey = req.headers['x-api-key'];
      const agent = typeof apiKey === 'string' ? provider.getAgentByApiKey(apiKey) : undefined;
      if (agent) req.agentId = agent.id;
      next();
      return;
    }
    res.status(401).json({ error: 'Unauthorized: log in, or send X-Api-Key (agent) or X-Admin-Key (admin)' });
  };
}
