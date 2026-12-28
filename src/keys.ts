// ---------------------------------------------------------------------------
// Command on the server: creates the admin or runtime key and shows it once.
//   npm run keys -- reset admin | reset runtime | first-start
// ---------------------------------------------------------------------------

import { AgentboardDB } from './db/database.js';
import { databasePath } from './config.js';
import { BoardService } from './services/board.service.js';
import { KEY_VARIABLES, readEnvironmentKeys, type ManagedKey } from './credentials.js';

const USAGE = 'Usage: npm run keys -- reset admin | reset runtime | reset admin runtime';

function isManagedKey(value: string): value is ManagedKey {
  return value === 'admin' || value === 'runtime';
}

/** Returns the lines to print. Throws with a readable message if it cannot run. */
export function runKeysCommand(args: readonly string[], env: NodeJS.ProcessEnv, isTerminal: boolean): string[] {
  const [command, ...kinds] = args;
  const fromEnvironment = readEnvironmentKeys(env);
  const dbPath = databasePath(env);

  // Used by run.sh. Without a terminal the key could end up in a log file.
  if (command === 'first-start') {
    if (!isTerminal || fromEnvironment.admin !== undefined) return [];
    return withService(dbPath, [], (service) => service.hasKey('admin') ? [] : show('admin', service.resetKey('admin')));
  }

  if (command !== 'reset' || kinds.length === 0 || !kinds.every(isManagedKey)) throw new Error(USAGE);
  for (const kind of kinds) {
    if (fromEnvironment[kind] === undefined) continue;
    throw new Error(`This key is set by ${KEY_VARIABLES[kind]}. Change ${KEY_VARIABLES[kind]} and restart the server.`);
  }
  return withService(dbPath, kinds, (service) => kinds.flatMap((kind) => show(kind, service.resetKey(kind))));
}

function withService(dbPath: string, replaced: readonly ManagedKey[], work: (service: BoardService) => string[]): string[] {
  const db = new AgentboardDB(dbPath, replaced);
  try {
    return work(new BoardService(db));
  } finally {
    db.close();
  }
}

function show(kind: ManagedKey, key: string): string[] {
  return ['', `Your new ${kind} key. It is shown only once, so save it now:`, '', `  ${key}`, ''];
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
