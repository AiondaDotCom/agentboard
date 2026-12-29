// ---------------------------------------------------------------------------
// Shared route helpers
// ---------------------------------------------------------------------------

import type { Response } from 'express';
import type { AuthenticatedRequest } from '../middleware/auth.js';
import { NotFoundError, ValidationError, DuplicateError, ConflictError, ForbiddenError } from '../../services/errors.js';

/** Read a route param defensively (missing params become ''). */
export function routeParam(req: { params: Record<string, string | string[] | undefined> }, name: string): string {
  return String(req.params[name] ?? '');
}

/** Agent id set by the auth middleware, or null for unauthenticated requests. */
export function agentIdOf(req: AuthenticatedRequest): string | null {
  return req.agentId ?? null;
}

/** Status and body for an error of the service layer. */
export function serviceErrorOf(err: unknown): { status: number; body: { error: string; code?: string } } {
  const error = err instanceof Error ? err.message : 'Unknown error';
  if (err instanceof NotFoundError) return { status: 404, body: { error } };
  if (err instanceof ValidationError) return { status: 400, body: { error } };
  if (err instanceof DuplicateError) return { status: 409, body: { error } };
  if (err instanceof ConflictError || err instanceof ForbiddenError) {
    return { status: err instanceof ConflictError ? 409 : 403, body: { error, ...(err.code === undefined ? {} : { code: err.code }) } };
  }
  return { status: 500, body: { error } };
}

/** Map service-layer errors to appropriate HTTP status codes. */
export function handleServiceError(res: Response, err: unknown): void {
  const { status, body } = serviceErrorOf(err);
  res.status(status).json(body);
}
