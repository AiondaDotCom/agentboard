import { Router } from 'express';
import type { Request, Response } from 'express';
import type { RuntimeReport } from '../../types.js';
import type { BoardService } from '../../services/board.service.js';
import { createApiGateMiddleware } from '../middleware/auth.js';
import { handleServiceError } from './helpers.js';

export function createRuntimeRoutes(service: BoardService): Router {
  const router = Router();

  // Shows host names, so it needs the same credentials as the rest of the API
  router.get('/', createApiGateMiddleware(service), (request: Request, res: Response): void => {
    void request;
    res.json(service.getRuntimeStatus());
  });

  router.post('/', (req: Request<Record<string, never>, unknown, Partial<Omit<RuntimeReport, 'reportedAt'>>>, res: Response): void => {
    const key = req.headers['x-api-key'];
    if (typeof key !== 'string' || key.length === 0) {
      res.status(401).json({ error: 'Missing X-Api-Key header' });
      return;
    }
    if (!service.isRuntimeKey(key)) {
      res.status(403).json({ error: 'Invalid runtime API key' });
      return;
    }
    try {
      res.json(service.reportRuntime(req.body));
    } catch (err) {
      handleServiceError(res, err);
    }
  });

  return router;
}
