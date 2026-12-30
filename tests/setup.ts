import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import request from 'supertest';
import { afterEach } from 'vitest';

// supertest listens on all addresses. If another local program holds the same port on
// one of them only, such as a board that is just running, that program answers instead.
// A socket file belongs to nobody else.
const { Test: supertestRequest } = request as unknown as { Test: { prototype: { _server?: Server; serverAddress: (app: Server, path: string) => string } } };
supertestRequest.prototype.serverAddress = function (app, route): string {
  if (app.address() === null) this._server = app.listen(path.join(os.tmpdir(), `${randomUUID().slice(0, 13)}.sock`));
  const address = app.address() as AddressInfo | string;
  return typeof address === 'string' ? `http+unix://${encodeURIComponent(address)}${route}` : `http://${address.family === 'IPv6' ? '[::1]' : '127.0.0.1'}:${String(address.port)}${route}`;
};

// Many tests in a row that never wait keep the worker from answering Vitest. After a
// minute, on slow machines, the run then fails although every test has passed.
afterEach(async () => { await setImmediate(); });
