// The browser keeps language, theme and what was read for each address. So the
// board comes back at the same port, unless another program has it now.
import { createServer } from 'node:net';
import type { Store } from './store.js';

const FILE = 'board.json';

function rememberedPort(store: Store): number | undefined {
  let saved: unknown;
  try { saved = store.read(FILE); } catch { return undefined; /* Damaged: only a convenience is lost */ }
  const port = (saved as { port?: unknown } | null | undefined)?.port;
  return typeof port === 'number' && Number.isInteger(port) && port >= 1024 && port <= 65_535 ? port : undefined;
}

function isFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once('error', () => { resolve(false); });
    probe.listen(port, '127.0.0.1', () => { probe.close(() => { resolve(true); }); });
  });
}

/** `port`: chosen by the person for this time. Returns the address to open. */
export async function startAtSamePort(ui: { start(port?: number): Promise<string> }, store: Store, port = 0): Promise<string> {
  if (port !== 0) return ui.start(port);
  const known = rememberedPort(store);
  if (known !== undefined) {
    // A second board may be open. The port stays the one for next time
    if (!await isFree(known)) return ui.start();
    try {
      return await ui.start(known);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
      return ui.start();
    }
  }
  const address = await ui.start();
  store.write(FILE, { port: Number(new URL(address).port) });
  return address;
}
