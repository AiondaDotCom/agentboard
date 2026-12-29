// ---------------------------------------------------------------------------
// Command on the server: creates the admin or runtime key and shows it once.
//   npm run keys -- reset admin | reset runtime | first-start
// Or shows by what clients recognise this server: npm run keys -- fingerprint
// Or removes owner keys that somebody else has stored: npm run keys -- forget-owner
// Or ends all accesses after a backup was restored, before the start: npm run keys -- after-restore
// ---------------------------------------------------------------------------

import { existsSync } from 'node:fs';
import { AgentboardDB } from './db/database.js';
import { databasePath } from './config.js';
import { fingerprint, keyId } from './e2e/keys.js';
import { keepFirstKey, removeFirstKey } from './first-key.js';
import { BoardService } from './services/board.service.js';
import { KEY_VARIABLES, readEnvironmentKeys, type EnvironmentKeys, type ManagedKey } from './credentials.js';

const USAGE = 'Usage: npm run keys -- reset admin | reset runtime | reset admin runtime | fingerprint | forget-owner | after-restore';

function isManagedKey(value: string): value is ManagedKey {
  return value === 'admin' || value === 'runtime';
}

/** Returns the lines to print. Throws with a readable message if it cannot run. */
export function runKeysCommand(args: readonly string[], env: NodeJS.ProcessEnv, isTerminal: boolean): string[] {
  const [command, ...kinds] = args;
  const fromEnvironment = readEnvironmentKeys(env);
  const dbPath = databasePath(env);

  // Used by run.sh and npm start. Without a terminal the key could end up in a log file.
  if (command === 'first-start') {
    if (!isTerminal || fromEnvironment.admin !== undefined) return [];
    return withService(dbPath, [], (service) => {
      if (service.hasKey('admin')) return [];
      const key = service.resetKey('admin');
      const isKept = keepFirstKey(keyId(service.e2e.serverKeys().publicKeys), key, env);
      return [...show('admin', key), ...(isKept ? ['The setup with "agentboard-client init" on this computer finds the key by itself and shows it once more.', ''] : [])];
    });
  }

  if (command === 'fingerprint') {
    return withService(dbPath, [], (service) => ['', 'Clients recognise this server by:', '', `  ${fingerprint(service.e2e.serverKeys().publicKeys)}`, '']);
  }

  if (command === 'forget-owner') {
    return withService(dbPath, [], (service) => {
      service.ownerKeys.forget();
      return ['', 'The server has forgotten the owner and the protected keys. On a computer the owner has used before, run "init" again and unlock: it stores both again. Projects and members stay as they are.', ''];
    });
  }

  if (command === 'after-restore') return afterRestore(dbPath, fromEnvironment);

  if (command !== 'reset' || kinds.length === 0 || !kinds.every(isManagedKey)) throw new Error(USAGE);
  for (const kind of kinds) {
    if (fromEnvironment[kind] === undefined) continue;
    throw new Error(`This key is set by ${KEY_VARIABLES[kind]}. Change ${KEY_VARIABLES[kind]} and restart the server.`);
  }
  return withService(dbPath, kinds, (service) => {
    // The first one is not valid any more
    if (kinds.includes('admin')) removeFirstKey(keyId(service.e2e.serverKeys().publicKeys), env);
    return kinds.flatMap((kind) => show(kind, service.resetKey(kind)));
  });
}

function afterRestore(dbPath: string, fromEnvironment: EnvironmentKeys): string[] {
  // Opening it would create an empty one
  if (!existsSync(dbPath)) throw new Error(`There is no database at ${dbPath}. Restore the backup first`);
  const old = AgentboardDB.plainKeys(dbPath);
  for (const kind of ['admin', 'runtime'] as const) {
    if (fromEnvironment[kind] === undefined || old[kind] !== fromEnvironment[kind]) continue;
    throw new Error(`Nothing was changed. This backup holds the key of ${KEY_VARIABLES[kind]} as plain text, so whoever has the backup has the key. Change ${KEY_VARIABLES[kind]} first, then run this command again.`);
  }
  return withService(dbPath, ['admin', 'runtime'], (service) => {
    const keys = service.beginAfterRestore(fromEnvironment);
    const shown = (['admin', 'runtime'] as const).flatMap((kind) => (keys[kind] === undefined ? ['', `The ${kind} key of ${KEY_VARIABLES[kind]} stays valid.`] : show(kind, keys[kind])));
    return [
      ...shown, 'No access from the backup is valid any more. Agents keep their names and tickets, but need a new access.', '',
      'Now start the server, sign in with the admin key and set up the agents again.',
      ...(service.e2e.getOwner() === null ? [] : ['Encrypted projects are read-only. On the computer you used last, open the local board of agentboard-client and choose "After a restore".']), '',
    ];
  });
}

function withService(dbPath: string, replaced: readonly ManagedKey[], work: (service: BoardService) => string[]): string[] {
  const db = new AgentboardDB(dbPath, replaced);
  try {
    return work(new BoardService(db));
  } finally {
    db.close();
  }
}

const PURPOSE: Readonly<Record<ManagedKey, readonly string[]>> = {
  admin: [
    'What it is for: signing in to this server as a person, in the browser and when',
    'you run "agentboard-client init". It is not the password that protects your',
    'encryption keys: you choose that one yourself, and the server never gets it.',
    'Lost it? Create a new one here: npm run keys -- reset admin',
  ],
  runtime: ['What it is for: collectors report with it which agents are working.'],
};

function show(kind: ManagedKey, key: string): string[] {
  return ['', `Your new ${kind} key for this Agentboard server. It is shown only once, so save it now:`, '', `  ${key}`, '', ...PURPOSE[kind], ''];
}

/* v8 ignore start -- program entry, the command itself is tested above */
if (/[\\/]keys\.[jt]s$/.test(process.argv[1] ?? '')) {
  try {
    for (const line of runKeysCommand(process.argv.slice(2), process.env, process.stdout.isTTY)) console.info(line);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
/* v8 ignore stop */
