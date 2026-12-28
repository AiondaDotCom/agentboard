import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { AgentboardDB } from '../../src/db/database.js';
import { BoardService } from '../../src/services/board.service.js';
import {
  createApiGateMiddleware,
  hasValidCredential,
  parseCookies,
  SESSION_COOKIE,
} from '../../src/api/middleware/auth.js';

describe('API gate', () => {
  let db: AgentboardDB;
  let service: BoardService;
  let app: express.Express;
  let provider: Parameters<typeof hasValidCredential>[0];

  beforeEach(() => {
    db = new AgentboardDB(':memory:');
    service = new BoardService(db);
    provider = {
      hasSession: (t): boolean => db.hasSession(t),
      getAgentByApiKey: (k): { id: string } | undefined => service.getAgentByApiKey(k),
      isAdminKey: (k): boolean => service.isAdminKey(k),
    };
    app = express();
    app.use(express.json());
    app.use('/api', createApiGateMiddleware(provider));
    app.put('/api/projects/x/columns', (_req, res) => { res.json({ ok: true }); });
  });

  afterEach(() => {
    db.close();
  });

  it('rejects anonymous requests with 401', async () => {
    const res = await request(app).put('/api/projects/x/columns').send({ columns: [] });
    expect(res.status).toBe(401);
    expect(res.body.error).toMatch(/Unauthorized/);
  });

  it('rejects unknown session, agent key and admin key', async () => {
    expect((await request(app).put('/api/projects/x/columns').set('Cookie', `${SESSION_COOKIE}=nope`)).status).toBe(401);
    expect((await request(app).put('/api/projects/x/columns').set('X-Api-Key', 'ab-nope')).status).toBe(401);
    expect((await request(app).put('/api/projects/x/columns').set('X-Admin-Key', 'admin-nope')).status).toBe(401);
  });

  it('accepts a valid browser session', async () => {
    db.createSession('tok-1');
    const res = await request(app).put('/api/projects/x/columns').set('Cookie', `other=1; ${SESSION_COOKIE}=tok-1`);
    expect(res.status).toBe(200);
  });

  it('does not accept the cookie of a person from another website', async () => {
    db.createSession('tok-1');
    const send = (headers: Record<string, string>): request.Test => request(app).put('/api/projects/x/columns')
      .set({ Cookie: `${SESSION_COOKIE}=tok-1`, Host: 'board.example:3000', ...headers });
    expect((await send({ Origin: 'http://board.example:3000' })).status).toBe(200);
    for (const headers of [{ Origin: 'http://board.example:9999' }, { Origin: 'null' }, { 'Sec-Fetch-Site': 'same-site' }]) {
      expect((await send(headers)).status).toBe(401);
    }
  });

  it('accepts a registered agent key', async () => {
    const agent = service.createAgent('gate-agent');
    const res = await request(app).put('/api/projects/x/columns').set('X-Api-Key', agent.apiKey);
    expect(res.status).toBe(200);
  });

  it('accepts the admin key', async () => {
    const res = await request(app).put('/api/projects/x/columns').set('X-Admin-Key', service.resetKey('admin'));
    expect(res.status).toBe(200);
  });

  it('hasValidCredential ignores empty and array headers', () => {
    expect(hasValidCredential(provider, {})).toBe(false);
    expect(hasValidCredential(provider, { cookie: `${SESSION_COOKIE}=`, 'x-api-key': '', 'x-admin-key': '' })).toBe(false);
    expect(hasValidCredential(provider, { 'x-api-key': ['a', 'b'], 'x-admin-key': ['a'] })).toBe(false);
  });

  it('parseCookies handles empty, missing and "=" in values', () => {
    expect(parseCookies(undefined)).toEqual({});
    expect(parseCookies('')).toEqual({});
    expect(parseCookies('a=1; b=x=y')).toEqual({ a: '1', b: 'x=y' });
  });
});
