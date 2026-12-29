// ---------------------------------------------------------------------------
// Hands the first admin key to "agentboard-client init" on the same computer, which
// shows it to the person and then removes the file. It never goes over the network:
// nobody but the user who started the server can read it.
// ---------------------------------------------------------------------------

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const FINGERPRINT_LENGTH = 40;

/** One file for each server, named by the start of its key id. */
function fileOf(serverKey: string, env: NodeJS.ProcessEnv): string {
  return path.join(env['AGENTBOARD_SETUP_DIR'] ?? path.join(os.homedir(), '.agentboard-setup'), `first-admin-key-${serverKey.slice(0, FINGERPRINT_LENGTH)}`);
}

/** False if it cannot be stored. The terminal shows the key as well, so nothing is lost. */
export function keepFirstKey(serverKey: string, key: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const file = fileOf(serverKey, env);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.rmSync(file, { force: true });
    fs.writeFileSync(file, key, { mode: 0o600, flag: 'wx' });
    return true;
  } catch {
    return false;
  }
}

/** `serverKey` is the fingerprint or the full key id. */
export function readFirstKey(serverKey: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  try {
    return fs.readFileSync(fileOf(serverKey, env), 'utf8');
  } catch {
    return undefined;
  }
}

export function removeFirstKey(serverKey: string, env: NodeJS.ProcessEnv = process.env): void {
  fs.rmSync(fileOf(serverKey, env), { force: true });
}
