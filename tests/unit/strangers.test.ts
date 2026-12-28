import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import express from 'express';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { StrangerMessages } from '../../src/api/strangers.js';

let http: Server;
beforeEach(async () => {
  const app = express();
  app.set('trust proxy', true);
  app.use(new StrangerMessages(3000).parser(1000));
  app.use((_req, res) => { res.json({}); });
  app.use((_error: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => { void next; res.status(400).json({}); });
  http = createServer(app).listen(0, '127.0.0.1');
  await once(http, 'listening');
});
afterEach(async () => {
  http.closeAllConnections();
  await new Promise((resolve) => http.close(resolve));
});

/** Sends all but the last byte of `{}`. */
async function begin(address: string): Promise<{ socket: Socket; finish: () => void; result: Promise<string> }> {
  const socket = connect((http.address() as AddressInfo).port, '127.0.0.1');
  const result = new Promise<string>((resolve) => { socket.once('data', (data) => { resolve(data.toString().slice(9, 12)); }).on('error', () => undefined).once('close', () => { resolve('closed'); }); });
  await once(socket, 'connect');
  const arrived = once(http, 'request');
  socket.write(`POST / HTTP/1.1\r\nHost: x\r\nX-Forwarded-For: ${address}\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{`);
  await arrived;
  return { socket, finish: (): void => { socket.write('}'); }, result };
}

it('drops the oldest unfinished message of whoever holds the most', async () => {
  const victim = await begin('10.0.0.1');
  const attacker = [];
  for (let n = 0; n < 20; n++) attacker.push(await begin('10.0.0.2'));
  expect(await Promise.all(attacker.slice(0, 18).map(({ result }) => result))).toEqual(Array(18).fill('closed'));
  for (const each of [victim, ...attacker.slice(18)]) {
    each.finish();
    expect(await each.result).toBe('200');
  }
  // What is complete no longer counts
  for (let n = 0; n < 5; n++) {
    const next = await begin('10.0.0.1');
    next.finish();
    expect(await next.result).toBe('200');
  }
});

it('waits half a minute', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const slow = await begin('10.0.0.1');
    vi.advanceTimersByTime(30_000);
    expect(await slow.result).toBe('closed');
  } finally {
    vi.useRealTimers();
  }
});
