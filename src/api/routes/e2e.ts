import { Router, type Request, type Response } from 'express';
import { BODY_TYPE, encodeBody } from '../../e2e/wire.js';
import type { BoardService } from '../../services/board.service.js';
import type { Actor } from '../../services/e2e-projects.js';
import { createActorAuthMiddleware, createAdminAuthMiddleware, createPersonAuthMiddleware, type AuthenticatedRequest } from '../middleware/auth.js';
import { handleServiceError, routeParam } from './helpers.js';

const answer = (work: (req: Request) => unknown) => (req: Request, res: Response): void => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    res.json(work(req) ?? { ok: true });
  } catch (error) {
    handleServiceError(res, error);
  }
};

/** The same with bytes in the answer. Errors stay JSON. */
const answerBytes = (work: (req: Request) => object) => (req: Request, res: Response): void => {
  try {
    const body = encodeBody(work(req));
    res.setHeader('Cache-Control', 'no-store').type(BODY_TYPE).send(body);
  } catch (error) {
    handleServiceError(res, error);
  }
};

const actorOf = (req: AuthenticatedRequest): Actor => (req.agentId === undefined ? 'person' : { agentId: req.agentId });

/**
 * /api/e2e – end-to-end encrypted projects. Mounted before the audit middleware:
 * the service logs what it can see itself, never the content of a request. Entries
 * travel as in `src/e2e/wire.ts`, in both directions.
 */
export function createE2eRoutes(service: BoardService): Router {
  const { e2e, ownerVault, ownerKeys, directory, restore } = service;
  const router = Router();
  const actor = createActorAuthMiddleware(service);
  const person = createPersonAuthMiddleware(service);
  const admin = createAdminAuthMiddleware(service);
  const id = (req: Request): string => routeParam(req, 'id');

  router.get('/owner', actor, answer(() => { const line = e2e.getOwnerLine(); return { keys: e2e.getOwner(), ...(line === null ? {} : { line }), ...(e2e.isOwnerConfirmed() ? {} : { unconfirmed: true }) }; }));
  router.put('/owner', admin, answer((req) => { const { keys, line, approval } = req.body as { keys?: unknown; line?: unknown; approval?: unknown }; return { keys: e2e.setOwner(keys, line, approval) }; }));
  router.put('/owner/change', admin, answer((req) => { ownerKeys.change(req.body); }));
  router.get('/owner/vault', person, answer(() => ownerVault.read()));
  router.put('/owner/vault', person, answer((req) => { ownerVault.replace(req.body); }));

  router.get('/directory', actor, answer(() => directory.read()));
  router.put('/directory', person, answer((req) => { directory.replace(req.body); }));
  // Readable projects: what a client missed while it was not connected
  router.get('/events', actor, answer((req) => service.getBoardEvents(req.query['before'] === undefined ? undefined : Number(req.query['before']))));

  router.get('/projects', actor, answer((req) => e2e.list(actorOf(req))));
  router.post('/projects', actor, answer((req) => e2e.create(req.body, actorOf(req))));
  router.get('/projects/:id/entries', actor, answerBytes((req) => e2e.read(id(req), Number(req.query['after'] ?? 0), actorOf(req))));
  router.post('/projects/:id/entries', actor, answer((req) => e2e.append(id(req), req.body, actorOf(req))));

  // Taking over a readable project. Every decision is a signed entry of the new one.
  router.get('/takeovers', person, answer(() => service.getAllProjects().map(({ id: source, name, takenOver }) => ({ id: source, name, takenOver }))));
  router.get('/takeovers/:id', person, answer((req) => service.getTakeoverSource(id(req), Number(req.query['from'] ?? 0))));
  const file = (req: Request): [string, string, number] => [id(req), routeParam(req, 'draftId'), Number(routeParam(req, 'version'))];
  router.get('/takeovers/:id/drafts/:draftId/:version', person, answer((req) => service.getTakeoverFile(...file(req))));
  router.get('/takeovers/:id/drafts/:draftId/:version/screenshots/:screenshotId', person, answer((req) => service.getTakeoverFile(...file(req), routeParam(req, 'screenshotId'))));
  router.get('/takeovers/:id/versions/:objectId/:version', person, answer((req) => service.getTakeoverVersion(id(req), routeParam(req, 'objectId'), Number(routeParam(req, 'version')))));
  router.delete('/takeovers/:id', admin, answer((req) => service.deleteTakenOverProject(id(req), req.body)));

  // After a backup was restored. Agents with check access see signed entries, but no blocks
  router.get('/restore', actor, answer((req) => restore.status(actorOf(req))));
  router.put('/restore/claims', actor, answer((req) => { const by = actorOf(req); if (by !== 'person') restore.claim(req.body, by.agentId); }));
  router.put('/restore/checks/:id', person, answer((req) => { restore.setChecks(id(req), req.body); }));
  router.get('/restore/projects/:id/chain', actor, answer((req) => restore.chain(id(req), Number(req.query['after'] ?? 0), actorOf(req))));
  router.get('/restore/projects/:id/aside', person, answerBytes((req) => restore.aside(id(req), Number(req.query['from'] ?? 0))));
  router.post('/restore/projects/:id/entries', actor, answer((req) => restore.deliver(id(req), req.body, actorOf(req))));
  router.put('/restore/projects/:id/choice', person, answer((req) => restore.choose(id(req), req.body)));
  router.post('/agents/:id/unblock', person, answer((req) => { service.unblockAgent(id(req), req.body); }));
  // Public: whoever has the key pair of the agent signs for it
  router.post('/agents/:id/access', answer((req) => service.devices.restart(id(req), req.body)));

  router.get('/agents', person, answer(() => service.getInvitableAgents()));
  router.post('/pairings', person, answer((req) => e2e.startPairing(req.body)));
  router.post('/pairings/:id/answer', person, answer((req) => { e2e.answerPairing(id(req), req.body); }));
  router.post('/pairings/:id/approve', person, answer((req) => { e2e.approvePairing(id(req), req.body); }));
  router.post('/pairings/:id/reject', person, answer((req) => { e2e.rejectPairing(id(req)); }));
  // Public: the agent has no key yet. The id is random, secret and short-lived.
  router.get('/pairings/:id', answer((req) => e2e.pairingStatus(id(req))));
  router.post('/pairings/:id/request', answer((req) => { e2e.requestPairing(id(req), req.body); }));
  router.post('/pairings/:id/reveal', answer((req) => { e2e.revealPairing(id(req), req.body); }));
  router.post('/pairings/:id/claim', answer((req) => e2e.claimPairing(id(req), req.body)));
  // Ends here: whatever comes next would log the body, and that can be an encrypted change
  router.use((_req, res) => { res.status(404).json({ error: 'Not found' }); });
  return router;
}
