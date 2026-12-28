import express, { type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { PART_LIMITS } from '../held-parts.js';
import { STRANGER_BODY, type StrangerMessages } from '../strangers.js';
import { hasValidCredential, type ApiGateProvider } from './auth.js';

const USUAL = 12 * 1024 * 1024;
/** One entry of an encrypted project, also when a client brings it back after a restore. */
const ENTRIES = /^\/api\/e2e\/(restore\/)?projects(\/[^/]+\/entries)?\/?$/;

/**
 * Parses JSON up to 12 MiB, but only from somebody with valid credentials. A ticket can
 * hold several texts of that size, and encrypted they are a third larger. So entries of
 * encrypted projects may be larger.
 */
export function jsonBodies(provider: ApiGateProvider, strangers: StrangerMessages): RequestHandler {
  const small = strangers.parser(STRANGER_BODY);
  const usual = express.json({ limit: USUAL });
  const large = express.json({ limit: PART_LIMITS.requestBytes });
  return (req: Request, res: Response, next: NextFunction): void => {
    const isLarge = req.method === 'POST' && ENTRIES.test(req.path) && Number(req.headers['content-length']) > USUAL;
    (!hasValidCredential(provider, req.headers) ? small : isLarge ? large : usual)(req, res, next);
  };
}
