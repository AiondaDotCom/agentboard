import express from 'express';
import request from 'supertest';
import { afterEach, expect, it, vi } from 'vitest';
import { warnAboutProxy } from '../../src/api/middleware/proxy-warning.js';

afterEach(() => { vi.restoreAllMocks(); });

const serve = (proxies?: string[]): express.Express => {
  const app = express();
  if (proxies !== undefined) app.set('trust proxy', proxies);
  app.use(warnAboutProxy());
  app.use((_req, res) => { res.end(); });
  return app;
};

it('says once that a proxy is not known', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  for (const proxies of [undefined, ['10.0.0.0/8']]) {
    warn.mockClear();
    const app = serve(proxies);
    await request(app).get('/');
    expect(warn).not.toHaveBeenCalled();
    for (let round = 0; round < 3; round++) await request(app).get('/').set('X-Forwarded-For', '192.0.2.1');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('TRUSTED_PROXIES'));
  }
});

it('stays silent for a known proxy', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const app = express();
  app.use((req, _res, next) => {
    // A socket file has no address
    Object.defineProperty(req.socket, 'remoteAddress', { value: '127.0.0.1' });
    next();
  }, serve(['127.0.0.1', '::1']));
  await request(app).get('/').set('X-Forwarded-For', '192.0.2.1');
  expect(warn).not.toHaveBeenCalled();
});
