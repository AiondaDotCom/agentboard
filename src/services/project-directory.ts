import type { AgentboardDB } from '../db/database.js';
import { DIRECTORY_PURPOSE, downgraded, parseDirectory, takenBack, type Decided, type ProjectDirectory } from '../e2e/directory.js';
import type { Encodable } from '../e2e/encoding.js';
import { isSigned, keyId, type PublicKeys, type Signature } from '../e2e/keys.js';
import { checked, DIRECTORY_SETTING, fieldsOf } from './e2e-projects.js';
import { ConflictError, ValidationError } from './errors.js';

export interface StoredDirectory { readonly directory: ProjectDirectory; readonly signature: Signature }

/** Another computer of the owner was faster. The client loads the current directory first. */
export class OutdatedDirectoryError extends ConflictError {
  override readonly code = 'directory_outdated';
}

/** Hands out the signed project directory. The clients check it themselves, this only keeps mistakes out. */
export class ProjectDirectoryService {
  constructor(
    private readonly db: AgentboardDB,
    private readonly requireOwner: () => PublicKeys,
    private readonly stored: (version: number) => void,
    /** Throws if the project can say itself what was decided. */
    private readonly check: (id: string, decided: Decided) => void,
    private readonly decided: (decided: Decided, id: string) => void,
  ) {}

  read(): StoredDirectory | { readonly directory: null } {
    return this.current() ?? { directory: null };
  }

  replace(input: unknown): void {
    const owner = this.requireOwner();
    const fields = fieldsOf(input);
    const directory = checked(() => parseDirectory(fields['directory']));
    const signature = fields['signature'] as Signature;
    if (directory.owner !== keyId(owner) || !isSigned(DIRECTORY_PURPOSE, directory as unknown as Encodable, signature, owner)) {
      throw new ValidationError('The project directory is not signed by the owner');
    }
    const added: [Decided, string][] = [];
    const isNew = this.db.transaction(() => {
      const current = this.current()?.directory;
      // The answer was lost and the client asks again
      if (current !== undefined && JSON.stringify(current) === JSON.stringify(directory)) return false;
      // New keys of the owner start with new numbers
      if (current?.owner === directory.owner && directory.version <= current.version) throw new OutdatedDirectoryError('The project directory was changed in the meantime');
      if (current !== undefined && downgraded(current, directory).length > 0) throw new ValidationError('An encrypted project cannot become readable again, and a deleted one cannot come back');
      // Whoever stole the earlier keys of the owner could have decided anything
      if (current?.owner === directory.owner && takenBack(current, directory).length > 0) throw new ValidationError('What was decided about a project after a restore stays decided');
      const deleted = Object.keys(directory.projects).filter((id) => directory.projects[id] === 'deleted' && current?.projects[id] !== 'deleted');
      if (deleted.some((id) => this.db.getProject(id) !== undefined || this.db.getDeletedProject(id) !== undefined)) throw new ConflictError('This project is still there. It counts as deleted only once it was removed for good');
      for (const [id, decision] of Object.entries(directory.decided ?? {})) {
        const before = current?.owner === directory.owner ? current.decided?.[id] : undefined;
        if (before?.as === decision.as && before.of === decision.of) continue;
        this.check(id, decision);
        added.push([decision, id]);
      }
      const { ed25519, mldsa65 } = signature;
      // Names of projects that are gone must not stay in free pages of the file
      if (Object.entries(current?.names ?? {}).some(([id, name]) => directory.names?.[id] !== name)) this.db.setSetting('scrub_pending', '1');
      this.db.setSetting(DIRECTORY_SETTING, JSON.stringify({ directory, signature: { ed25519, mldsa65 } }));
      return true;
    });
    this.db.scrubIfPending();
    if (isNew) this.stored(directory.version);
    for (const [decision, id] of added) this.decided(decision, id);
  }

  private current(): StoredDirectory | undefined {
    const stored = this.db.getSetting(DIRECTORY_SETTING);
    return stored === undefined ? undefined : JSON.parse(stored) as StoredDirectory;
  }
}
