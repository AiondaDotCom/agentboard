import { Router } from 'express';
import type { Request, Response } from 'express';
import type { BoardService } from '../../services/board.service.js';
import { createPersonAuthMiddleware, type AuthenticatedRequest } from '../middleware/auth.js';
import { agentIdOf, handleServiceError, routeParam } from './helpers.js';

export function createAgentRoutes(service: BoardService): Router {
  const router: Router = Router();
  const person = createPersonAuthMiddleware(service);

  // POST /api/agents - Register a new agent (person or admin key). The key is only in this answer
  router.post('/', person, (req: Request, res: Response): void => {
    try {
      const { name } = req.body as { name?: unknown };
      const agent = service.createAgent(name as string, agentIdOf(req as AuthenticatedRequest));
      res.status(201).json(agent);
    } catch (err) {
      handleServiceError(res, err);
    }
  });

  // GET /api/agents - List all agents, removed ones included (never with keys)
  router.get('/', (_req: Request, res: Response): void => {
    res.json(service.getAllAgents());
  });

  // DELETE /api/agents/:id - Remove an agent; its name and work stay
  router.delete('/:id', person, (req: Request, res: Response): void => {
    try {
      service.deactivateAgent(routeParam(req, 'id'), agentIdOf(req as AuthenticatedRequest));
      res.status(204).end();
    } catch (err) {
      handleServiceError(res, err);
    }
  });

  // POST /api/agents/:id/key - Replace a lost or leaked key
  router.post('/:id/key', person, (req: Request, res: Response): void => {
    try {
      res.json(service.replaceAgentKey(routeParam(req, 'id')));
    } catch (err) {
      handleServiceError(res, err);
    }
  });

  // POST /api/agents/:id/reactivate - Let a removed agent back in with a new key
  router.post('/:id/reactivate', person, (req: Request, res: Response): void => {
    try {
      res.json(service.reactivateAgent(routeParam(req, 'id')));
    } catch (err) {
      handleServiceError(res, err);
    }
  });

  return router;
}
