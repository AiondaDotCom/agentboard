import { Router } from 'express';
import type { Request, Response } from 'express';
import type { BoardService } from '../../services/board.service.js';
import { createAdminAuthMiddleware } from '../middleware/auth.js';
import { handleServiceError } from './helpers.js';

/**
 * Admin key changes. A browser session is not enough: whoever took over an
 * open browser must not be able to lock the owner out.
 *
 * Mounted before the audit middleware, because the body holds the new key.
 */
export function createAdminRoutes(service: BoardService): Router {
  const router: Router = Router();
  router.use(createAdminAuthMiddleware(service));

  const change = (apply: (newKey: unknown) => void) => (req: Request, res: Response): void => {
    try {
      apply((req.body as { new_key?: unknown }).new_key);
      res.status(204).end();
    } catch (err) {
      handleServiceError(res, err);
    }
  };

  // The current key stays valid until the new one is used for the first time.
  router.post('/key', change((key) => { service.announceAdminKey(key); }));
  // For a lost computer: takes effect at once and ends every browser session.
  router.post('/key/replace-now', change((key) => { service.replaceAdminKeyNow(key); }));

  return router;
}
