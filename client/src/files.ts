import fs from 'node:fs';
import path from 'node:path';
import { filesOf, type SignedFile } from '../../src/e2e/attachments.js';
import { isObjectId, type BoardState } from '../../src/e2e/board.js';
import { envelopeHash, parseEnvelope, type Envelope } from '../../src/e2e/envelope.js';
import { ServerError, type Api } from './api.js';
import { TamperError } from './project.js';
import { projectPath, type Store } from './store.js';
import { route } from './route.js';

const HASH = /^[0-9a-f]{64}$/;
const isName = (ticketId: unknown, hash: unknown): boolean => isObjectId(ticketId) && typeof hash === 'string' && HASH.test(hash);

/**
 * Large content of a project (HTML of drafts, screenshots) in the local copy, one
 * encrypted file each. The entries only name it by its hash, and the copy counts
 * as complete only with all of it.
 */
export class Files {
  constructor(private readonly projectId: string, private readonly api: Api, private readonly store: Store) {}

  /** Loads what is missing. Returns what the server does not have. */
  async complete(state: BoardState): Promise<string[]> {
    const missing: string[] = [];
    for (const [hash, ticketId] of filesOf(state)) {
      if (this.has(ticketId, hash)) continue;
      try {
        const envelope = parsed(await this.api.call('GET', route`/projects/${this.projectId}/files/${hash}`));
        if (envelope === undefined || envelopeHash(envelope) !== hash) throw new TamperError(`it exchanged or changed a file of ticket ${ticketId}`);
        this.save({ hash, ticketId, envelope });
      } catch (error) {
        if (!(error instanceof ServerError) || error.status !== 404) throw error;
        // Asked for each time: it may turn up in an old copy
        if (state.lost.has(hash)) continue;
        missing.push(ticketId);
      }
    }
    return missing;
  }

  has(ticketId: string, hash: string): boolean { return isName(ticketId, hash) && fs.existsSync(path.join(this.store.directory, this.name(ticketId, hash))); }

  save({ hash, ticketId, envelope }: SignedFile): void {
    const name = this.name(ticketId, hash);
    fs.mkdirSync(path.dirname(path.join(this.store.directory, name)), { recursive: true, mode: 0o700 });
    this.store.write(name, envelope);
  }

  /** Only looks: the names can come from the server or from an entry nobody has checked. */
  find(ticketId: string, hash: string): Envelope | undefined {
    if (!isName(ticketId, hash)) return undefined;
    try {
      const envelope = parsed(this.store.read(this.name(ticketId, hash)));
      return envelope !== undefined && envelopeHash(envelope) === hash ? envelope : undefined;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return undefined;
    }
  }

  /** For a file of the checked project. A damaged one is removed, so that the next synchronisation loads it again. */
  read(ticketId: string, hash: string): Envelope {
    const name = this.name(ticketId, hash);
    const envelope = this.find(ticketId, hash);
    if (envelope !== undefined) return envelope;
    this.store.remove(name);
    throw new Error('This content is damaged in the local copy. It is loaded again with the next change or request');
  }

  /** Without a ticket: everything of the project. */
  remove(ticketId: string | null): void {
    // An order that a closing entry carries can name anything. Under such a name nothing was ever saved
    if (ticketId !== null && !isObjectId(ticketId)) return;
    fs.rmSync(path.join(this.store.directory, ticketId === null ? this.directory : this.directoryOf(ticketId)), { recursive: true, force: true });
  }

  private get directory(): string { return projectPath(this.projectId, 'files'); }

  /** By ticket, so that nothing stays behind when the ticket is removed for good. */
  private directoryOf(ticketId: string): string { return path.join(this.directory, ticketId); }

  private name(ticketId: string, hash: string): string {
    if (!isName(ticketId, hash)) throw new Error('Invalid name of a file');
    return path.join(this.directoryOf(ticketId), `${hash}.json`);
  }
}

function parsed(value: unknown): Envelope | undefined {
  try {
    return parseEnvelope(value);
  } catch {
    return undefined;
  }
}
