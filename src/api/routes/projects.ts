import { Router } from 'express';
import type { Request, Response } from 'express';
import type { BoardService } from '../../services/board.service.js';
import { createActorAuthMiddleware, createAdminAuthMiddleware, type AuthenticatedRequest } from '../middleware/auth.js';
import { agentIdOf, handleServiceError, routeParam } from './helpers.js';

export function createProjectRoutes(service: BoardService): Router {
  const router: Router = Router();
  const adminAuth = createAdminAuthMiddleware(service);
  const actorAuth = createActorAuthMiddleware(service);

  // POST /api/projects - Create a new project (admin auth required)
  router.post('/', adminAuth, (req: Request, res: Response): void => {
    try {
      const { name, description, columns } = req.body as { name?: unknown; description?: unknown; columns?: unknown };
      const project = service.createProject(
        name as string,
        typeof description === 'string' ? description : undefined,
        agentIdOf(req as AuthenticatedRequest),
        columns,
      );
      res.status(201).json(project);
    } catch (err) {
      handleServiceError(res, err);
    }
  });

  // PATCH /api/projects/:id - Update name/description/columns (admin auth required)
  router.patch('/:id', adminAuth, (req: Request, res: Response): void => {
    try {
      const { name, description, columns } = req.body as { name?: unknown; description?: unknown; columns?: unknown };
      const updates: { name?: string; description?: string; columns?: unknown } = {};
      if (name !== undefined) updates.name = name as string;
      if (description !== undefined) updates.description = description as string;
      if (columns !== undefined) updates.columns = columns;
      const project = service.updateProject(routeParam(req, 'id'), updates, agentIdOf(req as AuthenticatedRequest));
      res.json(project);
    } catch (err) {
      handleServiceError(res, err);
    }
  });

  // PUT /api/projects/:id/columns - Used by the board UI, open to agents too
  // (like the ticket open/close routes); an agent key is logged as that agent
  router.put('/:id/columns', (req: Request, res: Response): void => {
    try {
      const { columns } = req.body as { columns?: unknown };
      const project = service.updateProject(routeParam(req, 'id'), { columns }, agentIdOf(req as AuthenticatedRequest));
      res.json(project);
    } catch (err) {
      handleServiceError(res, err);
    }
  });

  // PUT /api/projects/:id/name - Used by the board UI, open to agents too like the columns
  router.put('/:id/name', (req: Request, res: Response): void => {
    try {
      const { name } = req.body as { name?: string };
      res.json(service.updateProject(routeParam(req, 'id'), { name: name ?? '' }, agentIdOf(req as AuthenticatedRequest)));
    } catch (err) {
      handleServiceError(res, err);
    }
  });

  // GET /api/projects - List all projects (no auth)
  router.get('/', (_req: Request, res: Response): void => {
    res.json(service.getAllProjects());
  });

  // GET /api/projects/:id - Get a single project (no auth)
  router.get('/:id', (req: Request, res: Response): void => {
    try {
      res.json(service.getProject(routeParam(req, 'id')));
    } catch (err) {
      handleServiceError(res, err);
    }
  });

  // DELETE /api/projects/:id - Hide a project (agents and people, restorable)
  router.delete('/:id', actorAuth, (req: Request, res: Response): void => {
    try {
      service.deleteProject(routeParam(req, 'id'), agentIdOf(req as AuthenticatedRequest));
      res.status(204).end();
    } catch (err) {
      handleServiceError(res, err);
    }
  });

  return router;
}
