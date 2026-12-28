import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';

// supertest listens on all addresses but connects to 127.0.0.1. If another local
// program holds the same port on 127.0.0.1 only, that program answers instead.
const { Test: supertestRequest } = request as unknown as { Test: { prototype: { _server?: Server; serverAddress: (app: Server, path: string) => string } } };
supertestRequest.prototype.serverAddress = function (app, path): string {
  if (app.address() === null) this._server = app.listen(0);
  const { port, family } = app.address() as AddressInfo;
  return `http://${family === 'IPv6' ? '[::1]' : '127.0.0.1'}:${String(port)}${path}`;
};
