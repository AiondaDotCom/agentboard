// ---------------------------------------------------------------------------
// Security headers for everything the server delivers
// ---------------------------------------------------------------------------

import type { Request, Response, NextFunction } from 'express';

/**
 * Second line of defence behind the Markdown sanitizer: scripts run only from
 * this server's own files, never inline. Inline styles stay allowed because the
 * UI sets colours through style attributes. External images are blocked, so
 * ticket content cannot send data to other hosts by loading one.
 */
export const APP_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  'font-src https://fonts.gstatic.com',
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "frame-src 'self'",
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'self'",
].join('; ');

/** Sets the defaults; a route may replace the policy with a stricter one. */
export function securityHeaders(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader('Content-Security-Policy', APP_CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  next();
}
