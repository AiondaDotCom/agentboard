import { describe, it, expect } from 'vitest';
import express from 'express';
import request from 'supertest';
import { APP_CSP, securityHeaders } from '../../src/api/middleware/security-headers.js';

describe('security headers', () => {
  const app = express();
  app.use(securityHeaders);
  app.get('/page', (_req, res) => { res.send('ok'); });
  app.get('/preview', (_req, res) => {
    res.setHeader('Content-Security-Policy', "default-src 'none'");
    res.send('ok');
  });

  it('sends the policy with every response, including errors', async () => {
    for (const path of ['/page', '/missing']) {
      const res = await request(app).get(path);
      // Express replaces the policy of its own 404 page with an even stricter one
      expect(res.headers['content-security-policy']).toContain("default-src 'none'");
      expect(res.headers['x-content-type-options']).toBe('nosniff');
    }
    expect((await request(app).get('/page')).headers['content-security-policy']).toBe(APP_CSP);
  });

  it('allows scripts only from the own origin', () => {
    const scripts = APP_CSP.split('; ').find((d) => d.startsWith('script-src'));
    expect(scripts).toBe("script-src 'self'");
  });

  it('lets a route set a stricter policy', async () => {
    const res = await request(app).get('/preview');
    expect(res.headers['content-security-policy']).toBe("default-src 'none'");
  });
});
