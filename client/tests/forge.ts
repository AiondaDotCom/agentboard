import { randomUUID } from 'node:crypto';
import { blockHash } from '../../src/e2e/block.js';
import { signEntry, type Admin, type Entry } from '../../src/e2e/entry.js';
import type { KeyPair } from '../../src/e2e/keys.js';
import { pack, type PackedChange } from '../../src/e2e/payload.js';
import type { StoredEntry } from '../../src/e2e/wire.js';
import type { Project, Workspace } from '../src/project.js';

export interface Forged {
  readonly changes?: readonly PackedChange[];
  readonly admin?: Admin;
  readonly author?: KeyPair;
  /** Another key than the one of the project. */
  readonly key?: Uint8Array;
  readonly epoch?: number;
  readonly time?: number;
  readonly head?: { readonly seq: number; readonly hash: string };
}

export const keyOf = (project: Project, epoch = project.state.epoch): Uint8Array => (project as unknown as { projectKeys: Map<number, Uint8Array> }).projectKeys.get(epoch) as Uint8Array;

/** An entry as only a changed client would make it: nothing is checked. */
export function forged({ identity }: Workspace, project: Project, { changes = [], admin, author = identity.keys, epoch = project.state.epoch, key = keyOf(project, epoch), time = Date.now(), head = project.state.head }: Forged): StoredEntry {
  const blocks = changes.length === 0 ? [] : pack(changes, { projectId: project.id, epoch }, key);
  const entry: Entry = signEntry(head, { projectId: project.id, epoch, time, operationId: randomUUID(), blocks: blocks.map(({ id, data }) => ({ id, hash: blockHash(data) })), ...(admin === undefined ? {} : { admin }) }, author);
  return { entry, blocks: blocks.map(({ data }) => data) };
}

/** Sends it past the checks of the client. */
export async function submit(workspace: Workspace, project: Project, given: Forged): Promise<StoredEntry> {
  const stored = forged(workspace, project, given);
  await workspace.api.call('POST', `/projects/${project.id}/entries`, { ...stored, keys: [] });
  return stored;
}
