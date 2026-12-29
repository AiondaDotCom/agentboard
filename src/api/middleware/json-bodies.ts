import express, { type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { E2eError } from '../../e2e/encoding.js';
import { BODY_TYPE, decodeBody } from '../../e2e/wire.js';
import { PART_LIMITS } from '../held-parts.js';
import { STRANGER_BODY, type StrangerMessages } from '../strangers.js';
import { hasValidCredential, type ApiGateProvider } from './auth.js';

const USUAL = 12 * 1024 * 1024;
/** One entry of an encrypted project, also when a client brings it back after a restore. */
const ENTRIES = /^\/api\/e2e\/(restore\/)?projects(\/[^/]+\/entries)?\/?$/;

/** JSON, or for encrypted projects also JSON with bytes. */
export function anyBody({ limit }: { limit: number }): RequestHandler {
  const [json, bytes] = [express.json({ limit }), express.raw({ limit, type: BODY_TYPE })];
  return (req, res, next) => {
    if (!req.path.startsWith('/api/e2e/') || req.headers['content-type'] !== BODY_TYPE) { json(req, res, next); return; }
    bytes(req, res, (error) => {
      if (error !== undefined) { next(error); return; }
      try {
        // Like JSON: no body at all is not an error
        const body = Buffer.isBuffer(req.body) && req.body.length > 0 ? decodeBody(req.body) : {};
        if (typeof body !== 'object' || body === null) throw new E2eError('Malformed message');
        req.body = body;
      } catch (problem) {
        next(Object.assign(problem as Error, { status: 400 }));
        return;
      }
      next();
    });
  };
}

/**
 * Parses bodies up to 12 MiB, but only from somebody with valid credentials. One entry of
 * an encrypted project can hold several texts of that size, so it may be larger.
 */
export function jsonBodies(provider: ApiGateProvider, strangers: StrangerMessages): RequestHandler {
  const small = strangers.parser(STRANGER_BODY, anyBody);
  const usual = anyBody({ limit: USUAL });
  const large = anyBody({ limit: PART_LIMITS.requestBytes });
  return (req: Request, res: Response, next: NextFunction): void => {
    const isLarge = req.method === 'POST' && ENTRIES.test(req.path) && Number(req.headers['content-length']) > USUAL;
    (!hasValidCredential(provider, req.headers) ? small : isLarge ? large : usual)(req, res, next);
  };
}
