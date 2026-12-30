import { expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import { ignoreClosedBrowser } from '../src/broken-connection.js';

function sending(error?: Error): { socket: Pick<WebSocket, 'send'>; sent: unknown[] } {
  const sent: unknown[] = [];
  const socket = { send: (data: unknown, done: (error?: Error) => void) => { sent.push(data); done(error); } } as unknown as Pick<WebSocket, 'send'>;
  ignoreClosedBrowser(socket);
  return { socket, sent };
}

it('takes a closed browser as the end of the connection, and nothing else', () => {
  for (const [error, expected] of [
    [undefined, undefined],
    [Object.assign(new Error('write ECANCELED'), { code: 'ECANCELED' }), undefined],
    [Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }), undefined],
    [Object.assign(new Error('too big'), { code: 'OTHER' }), 'too big'],
    [new Error('no code'), 'no code'],
  ] as const) {
    const { socket, sent } = sending(error);
    const done = vi.fn((given?: Error) => given?.message);
    socket.send('data', done);
    expect(done).toHaveReturnedWith(expected);
    expect(sent).toEqual(['data']);
  }
  expect(() => { sending().socket.send('without callback'); }).not.toThrow();
});
