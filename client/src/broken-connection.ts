import type { WebSocket } from 'ws';

const GONE = ['ECANCELED', 'EPIPE', 'ECONNRESET', 'ERR_STREAM_DESTROYED', 'ERR_STREAM_WRITE_AFTER_END'];

/** Somebody reloads the page or closes the tab while something is being sent. That is no error, and the browser asks again. */
export function ignoreClosedBrowser(socket: Pick<WebSocket, 'send'>): void {
  const send = socket.send.bind(socket) as (data: unknown, done: (error?: Error) => void) => void;
  const isGone = (error?: Error): boolean => GONE.includes((error as NodeJS.ErrnoException | undefined)?.code ?? '');
  socket.send = (data: unknown, done?: unknown): void => {
    send(data, (error) => { if (typeof done === 'function') (done as (error?: Error) => void)(isGone(error) ? undefined : error); });
  };
}
