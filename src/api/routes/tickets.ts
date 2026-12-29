import { Router } from 'express';
import type { Request, Response } from 'express';
import type { BoardService } from '../../services/board.service.js';
import type { AuthenticatedRequest } from '../middleware/auth.js';
import { createAuthMiddleware } from '../middleware/auth.js';
import { handleServiceError, routeParam, agentIdOf } from './helpers.js';
import type { WorkTypeFilter } from '../../types.js';

// ---------------------------------------------------------------------------
// Ticket + Comment routes (nested under /api/projects/:id)
// ---------------------------------------------------------------------------

export function createTicketRoutes(service: BoardService): Router {
  const router: Router = Router({ mergeParams: true });
  const auth = createAuthMiddleware(service);

  // POST /api/projects/:id/tickets
  router.post('/tickets', auth, (req: Request, res: Response): void => {
    try {
      const projectId = routeParam(req, 'id');
      const { title, description, column, group, blocked_reason, depends_on, priority, work_type } = req.body as {
        title?: unknown;
        description?: unknown;
        column?: unknown;
        group?: unknown;
        blocked_reason?: unknown;
        depends_on?: unknown;
        priority?: unknown;
        work_type?: unknown;
      };
      const agentId = agentIdOf(req as AuthenticatedRequest);

      const ticket = service.createTicket(
        projectId,
        title as string,
        typeof description === 'string' ? description : undefined,
        column as string | undefined,
        agentId,
        typeof group === 'string' ? group : undefined,
        blocked_reason as string | null | undefined,
        depends_on,
        priority,
        work_type,
      );
      res.locals['ticketId'] = ticket.id;
      res.status(201).json(ticket);
    } catch (err) {
      handleServiceError(res, err);
    }
  });

  // GET /api/projects/:id/tickets?column=in_review&work_type=mechanical&page=1&per_page=20
  router.get('/tickets', (req: Request, res: Response): void => {
    try {
      const projectId = routeParam(req, 'id');
      const column = typeof req.query['column'] === 'string' ? req.query['column'] : undefined;
      const workType = typeof req.query['work_type'] === 'string' ? req.query['work_type'] : undefined;
      const pageParam = req.query['page'];
      const perPageParam = req.query['per_page'];
      const page = pageParam !== undefined && pageParam !== '' ? Number(pageParam) : undefined;
      const perPage = perPageParam !== undefined && perPageParam !== '' ? Number(perPageParam) : undefined;
      // work_type is validated by the service (unknown values → 400)
      res.json(service.getTicketsByProject(projectId, null, { column, work_type: workType as WorkTypeFilter | undefined, page, per_page: perPage }));
    } catch (err) {
      handleServiceError(res, err);
    }
  });

  // GET /api/projects/:id/tickets/:ticketId
  router.get('/tickets/:ticketId', (req: Request, res: Response): void => {
    try {
      const projectId = routeParam(req, 'id');
      const ticketId = routeParam(req, 'ticketId');

      // Optional agent detection for viewing indicator (no auth required)
      const apiKey = req.headers['x-api-key'];
      const agent = typeof apiKey === 'string' ? service.getAgentByApiKey(apiKey) : undefined;

      res.json(service.getTicket(projectId, ticketId, agent?.id ?? null));
    } catch (err) {
      handleServiceError(res, err);
    }
  });

  // PATCH /api/projects/:id/tickets/:ticketId
  router.patch('/tickets/:ticketId', auth, (req: Request, res: Response): void => {
    try {
      const projectId = routeParam(req, 'id');
      const ticketId = routeParam(req, 'ticketId');
      const { title, description, column, group, blocked_reason, depends_on, priority, work_type } = req.body as {
        title?: unknown;
        description?: unknown;
        column?: unknown;
        group?: unknown;
        blocked_reason?: unknown;
        depends_on?: unknown;
        priority?: unknown;
        work_type?: unknown;
      };
      const agentId = agentIdOf(req as AuthenticatedRequest);

      const updates: {
        title?: string;
        description?: string;
        column?: string;
        group?: string | null;
        blockedReason?: string | null;
        dependsOn?: unknown;
        priority?: unknown;
        workType?: unknown;
      } = {};
      if (title !== undefined) updates.title = title as string;
      if (description !== undefined) updates.description = description as string;
      if (column !== undefined) updates.column = column as string;
      if (group !== undefined) updates.group = group as string | null;
      if (blocked_reason !== undefined) updates.blockedReason = blocked_reason as string | null;
      if (depends_on !== undefined) updates.dependsOn = depends_on;
      if (priority !== undefined) updates.priority = priority;
      if (work_type !== undefined) updates.workType = work_type;

      const ticket = service.updateTicket(projectId, ticketId, updates, agentId);
      res.json(ticket);
    } catch (err) {
      handleServiceError(res, err);
    }
  });

  // PATCH /api/projects/:id/tickets/:ticketId/move
  router.patch('/tickets/:ticketId/move', auth, (req: Request, res: Response): void => {
    try {
      const projectId = routeParam(req, 'id');
      const ticketId = routeParam(req, 'ticketId');
      const { column } = req.body as { column?: unknown };
      const agentId = agentIdOf(req as AuthenticatedRequest);

      const ticket = service.moveTicket(projectId, ticketId, column as string, agentId);
      res.json(ticket);
    } catch (err) {
      handleServiceError(res, err);
    }
  });

  // PATCH /api/projects/:id/tickets/:ticketId/project
  router.patch('/tickets/:ticketId/project', auth, (req: Request, res: Response): void => {
    try {
      const projectId = routeParam(req, 'id');
      const ticketId = routeParam(req, 'ticketId');
      const { target_project_id, column } = req.body as { target_project_id?: unknown; column?: unknown };
      const agentId = agentIdOf(req as AuthenticatedRequest);

      const ticket = service.moveTicketToProject(
        projectId,
        ticketId,
        target_project_id,
        typeof column === 'string' ? column : undefined,
        agentId,
      );
      res.json(ticket);
    } catch (err) {
      handleServiceError(res, err);
    }
  });

  // PATCH /api/projects/:id/tickets/:ticketId/assign
  router.patch('/tickets/:ticketId/assign', auth, (req: Request, res: Response): void => {
    try {
      const projectId = routeParam(req, 'id');
      const ticketId = routeParam(req, 'ticketId');
      const { assignee_id } = req.body as { assignee_id?: unknown };
      const actorId = agentIdOf(req as AuthenticatedRequest);

      if (typeof assignee_id === 'string' && assignee_id !== '') {
        const ticket = service.assignTicket(projectId, ticketId, assignee_id, actorId);
        res.json(ticket);
      } else {
        const ticket = service.unassignTicket(projectId, ticketId, actorId);
        res.json(ticket);
      }
    } catch (err) {
      handleServiceError(res, err);
    }
  });

  // DELETE /api/projects/:id/tickets/:ticketId
  router.delete('/tickets/:ticketId', auth, (req: Request, res: Response): void => {
    try {
      const projectId = routeParam(req, 'id');
      const ticketId = routeParam(req, 'ticketId');
      service.deleteTicket(projectId, ticketId, agentIdOf(req as AuthenticatedRequest));
      res.status(204).end();
    } catch (err) {
      handleServiceError(res, err);
    }
  });

  // POST /api/projects/:id/tickets/:ticketId/comments
  router.post('/tickets/:ticketId/comments', auth, (req: Request, res: Response): void => {
    try {
      const projectId = routeParam(req, 'id');
      const ticketId = routeParam(req, 'ticketId');
      const { body } = req.body as { body?: unknown };
      // auth middleware ran before this handler, so agentId is always set
      const agentId = agentIdOf(req as AuthenticatedRequest) as string;

      const comment = service.createComment(projectId, ticketId, agentId, body as string);
      res.status(201).json(comment);
    } catch (err) {
      handleServiceError(res, err);
    }
  });

  // GET /api/projects/:id/tickets/:ticketId/comments
  router.get('/tickets/:ticketId/comments', (req: Request, res: Response): void => {
    try {
      const projectId = routeParam(req, 'id');
      const ticketId = routeParam(req, 'ticketId');
      res.json(service.getCommentsByTicket(projectId, ticketId));
    } catch (err) {
      handleServiceError(res, err);
    }
  });

  // GET /api/projects/:id/tickets/:ticketId/revisions
  router.get('/tickets/:ticketId/revisions', (req: Request, res: Response): void => {
    try {
      const projectId = routeParam(req, 'id');
      const ticketId = routeParam(req, 'ticketId');
      res.json(service.getRevisionsByTicket(projectId, ticketId));
    } catch (err) {
      handleServiceError(res, err);
    }
  });

  return router;
}

// ---------------------------------------------------------------------------
// Human action routes (no agent key required; one that is sent is logged)
// ---------------------------------------------------------------------------

export function createHumanTicketRoutes(service: BoardService): Router {
  const router: Router = Router({ mergeParams: true });

  // POST /api/projects/:id/tickets/:ticketId/open
  router.post('/tickets/:ticketId/open', (req: Request, res: Response): void => {
    try {
      const projectId = routeParam(req, 'id');
      const ticketId = routeParam(req, 'ticketId');
      res.json(service.openTicket(projectId, ticketId, agentIdOf(req as AuthenticatedRequest)));
    } catch (err) {
      handleServiceError(res, err);
    }
  });

  // POST /api/projects/:id/tickets/:ticketId/close
  router.post('/tickets/:ticketId/close', (req: Request, res: Response): void => {
    try {
      const projectId = routeParam(req, 'id');
      const ticketId = routeParam(req, 'ticketId');
      res.json(service.closeTicket(projectId, ticketId, agentIdOf(req as AuthenticatedRequest)));
    } catch (err) {
      handleServiceError(res, err);
    }
  });

  // POST /api/projects/:id/tickets/:ticketId/project (human action)
  router.post('/tickets/:ticketId/project', (req: Request, res: Response): void => {
    try {
      const projectId = routeParam(req, 'id');
      const ticketId = routeParam(req, 'ticketId');
      const { target_project_id, column } = req.body as { target_project_id?: unknown; column?: unknown };
      res.json(service.moveTicketToProject(
        projectId,
        ticketId,
        target_project_id,
        typeof column === 'string' ? column : undefined,
        agentIdOf(req as AuthenticatedRequest),
      ));
    } catch (err) {
      handleServiceError(res, err);
    }
  });

  // POST /api/projects/:id/tickets/:ticketId/assign (human action)
  router.post('/tickets/:ticketId/assign', (req: Request, res: Response): void => {
    try {
      const projectId = routeParam(req, 'id');
      const ticketId = routeParam(req, 'ticketId');
      const { assignee_id } = req.body as { assignee_id?: unknown };

      if (typeof assignee_id === 'string' && assignee_id !== '') {
        res.json(service.assignTicket(projectId, ticketId, assignee_id, agentIdOf(req as AuthenticatedRequest)));
      } else {
        res.json(service.unassignTicket(projectId, ticketId, agentIdOf(req as AuthenticatedRequest)));
      }
    } catch (err) {
      handleServiceError(res, err);
    }
  });

  return router;
}
