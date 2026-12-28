import fs from 'node:fs';

const OWNER_ONLY = 0o600;
const isOpenToOthers = (file: string): boolean => (fs.statSync(file).mode & 0o077) !== 0;

/**
 * The database holds readable projects and the secret key of the server, so only its own
 * user may read it. Runs before it is opened: SQLite gives the files next to it the same
 * rights. Some volumes and foreign owners do not allow that, then the server only warns.
 * Only the server does this: the command for keys may run as another user, and must not
 * lock the server out.
 */
export function protectDatabase(file: string): void {
  // Windows has no such rights
  if (file === ':memory:' || process.platform === 'win32') return;
  try {
    fs.closeSync(fs.openSync(file, 'wx', OWNER_ONLY));
  } catch { /* It exists, or cannot be created: SQLite then says why */ }
  const open = [file, `${file}-wal`, `${file}-shm`, `${file}-journal`].filter((each) => fs.existsSync(each) && isOpenToOthers(each)).filter((each) => {
    try {
      fs.chmodSync(each, OWNER_ONLY);
    } catch { /* Not the owner, or a volume without rights */ }
    return isOpenToOthers(each);
  });
  if (open.length > 0) console.warn(`Other users of this computer may be able to read ${open.join(', ')}. The server could not change that. Protect the directory yourself, for example with "chmod 700"`);
}
