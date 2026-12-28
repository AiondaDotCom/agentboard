import type { Request, Response, NextFunction } from 'express';
import type { AgentboardDB } from '../../db/database.js';
import type { AuthenticatedRequest } from './auth.js';
import { pubsub, EVENTS } from '../../graphql/pubsub.js';

export function createAuditMiddleware(db: AgentboardDB): (req: Request, res: Response, next: NextFunction) => void {
  return (req: Request, res: Response, next: NextFunction): void => {
    const method = req.method;
    // A search text can hold any content, so only the route is logged.
    const path = req.originalUrl.startsWith('/api/search') ? '/api/search' : req.originalUrl;
    const requestBody = method !== 'GET' ? JSON.stringify(req.body as Record<string, unknown>) : '';

    res.on('finish', () => {
      // Without a credential nobody may fill the log: only the attempt is kept.
      const refused = res.statusCode === 401;
      const agentId = (req as AuthenticatedRequest).agentId ?? null;
      try {
        const entry = db.logAudit(agentId, method, refused ? path.slice(0, 200) : path, res.statusCode, refused ? '' : requestBody, (res.locals['ticketId'] as string | undefined) ?? null);
        pubsub.publish(EVENTS.AUDIT_ADDED, {
          auditAdded: {
            id: entry.id,
            agentId: entry.agentId,
            method: entry.method,
            path: entry.path,
            statusCode: entry.statusCode,
            requestBody: entry.requestBody,
            timestamp: entry.timestamp,
          },
        });
      } catch {
        // Don't let audit logging break the response
      }
    });

    next();
  };
}
