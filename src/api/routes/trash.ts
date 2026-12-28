import { Router } from 'express';
import type { Request, Response } from 'express';
import type { BoardService } from '../../services/board.service.js';
import { createAdminAuthMiddleware, createPersonAuthMiddleware } from '../middleware/auth.js';
import { handleServiceError, routeParam } from './helpers.js';

type Handler = (req: Request, res: Response) => void;

const guarded = (handler: Handler): Handler => (req, res) => {
  try {
    handler(req, res);
  } catch (err) {
    handleServiceError(res, err);
  }
};

const deletionIdOf = (req: Request): unknown => (req.body as { deletion_id?: unknown }).deletion_id;

/** /api/trash – deleted projects. People view and restore, admins delete for good. */
export function createProjectTrashRoutes(service: BoardService): Router {
  const router: Router = Router();
  const person = createPersonAuthMiddleware(service);
  const admin = createAdminAuthMiddleware(service);

  router.get('/', person, guarded((_req, res) => { res.json(service.getDeletedProjects()); }));
  router.post('/:id/restore', person, guarded((req, res) => { res.json(service.restoreProject(routeParam(req, 'id'))); }));
  router.delete('/:id', admin, guarded((req, res) => {
    res.json({ deleted: true, wiped: service.purgeProject(routeParam(req, 'id'), deletionIdOf(req)) });
  }));
  return router;
}

/** /api/projects/:id/trash – deleted tickets of a project. */
export function createTicketTrashRoutes(service: BoardService): Router {
  const router: Router = Router({ mergeParams: true });
  const person = createPersonAuthMiddleware(service);
  const admin = createAdminAuthMiddleware(service);
  const target = (req: Request): [string, string] => [routeParam(req, 'id'), routeParam(req, 'ticketId')];

  router.get('/trash', person, guarded((req, res) => { res.json(service.getDeletedTickets(routeParam(req, 'id'))); }));
  router.get('/trash/:ticketId', person, guarded((req, res) => { res.json(service.getDeletedTicket(...target(req))); }));
  router.post('/trash/:ticketId/restore', person, guarded((req, res) => { res.json(service.restoreTicket(...target(req))); }));
  router.delete('/trash/:ticketId', admin, guarded((req, res) => {
    res.json({ deleted: true, wiped: service.purgeTicket(...target(req), deletionIdOf(req)) });
  }));
  return router;
}
