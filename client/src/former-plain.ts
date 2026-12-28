import { BoardRuleError } from '../../src/e2e/board.js';
import type { Project as PlainProject } from '../../src/types.js';
import { message, MessageError } from './message.js';
import { ownValue } from './own-value.js';
import type { Workspace } from './project.js';
import { projectView } from './view.js';

/** A project without encryption that only earlier keys of the owner had allowed. */
export interface FormerPlain {
  readonly id: string;
  /** What the server calls it now. */
  readonly name: string;
  readonly names: readonly string[];
  /** An encrypted project has the same name. */
  readonly isTwin: boolean;
  /** Has characters that nobody can see, so that it only looks like another name. */
  readonly isOdd: boolean;
}

const INVISIBLE = /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cc}\u{2800}]/gu;
/** An emoji may be put together with some of them. */
const EMOJI = /\p{Extended_Pictographic}[\u{FE0F}\u{200D}\p{Extended_Pictographic}\p{Emoji_Modifier}]*/gu;

/** Names that look the same to a person. */
export const plainName = (name: string): string => name.normalize('NFKC').replace(INVISIBLE, '').replace(/\s+/g, ' ').trim().toLowerCase();

export const isOdd = (name: string): boolean => name.replace(EMOJI, '').search(INVISIBLE) >= 0;

/** Its name could be the one that a readable project copies. */
export function requireAllReadable(workspace: Workspace): void {
  const unreadable = [...workspace.problems.keys()].find((id) => id !== 'project-directory' && !workspace.vanished.has(id));
  if (unreadable !== undefined) throw new MessageError(message('The encrypted project {id} cannot be read right now, so nobody can tell whether a readable one copies its name. Nothing was allowed. Solve that first.', { id: unreadable }));
}

/** After a change of the owner's keys, until the person has decided. */
export async function formerPlain(workspace: Workspace): Promise<FormerPlain[]> {
  const former = workspace.directory.formerPlain();
  if (Object.keys(former).length === 0) return [];
  const secret = (await workspace.refresh()).map((project) => plainName(projectView(project).name));
  const listed = await workspace.api.request<PlainProject[]>('GET', '/api/projects');
  return listed.flatMap(({ id, name, takenOver }) => {
    const names = ownValue(former, id);
    return names === undefined || takenOver !== undefined ? [] : [{ id, name, names, isTwin: secret.includes(plainName(name)), isOdd: isOdd(name) }];
  });
}

/** Allows exactly these, under the names the person has seen. All others are not asked about again. */
export async function confirmFormerPlain(workspace: Workspace, confirmed: readonly Pick<FormerPlain, 'id' | 'name'>[]): Promise<void> {
  const shown = await formerPlain(workspace);
  if (confirmed.some(({ id, name }) => !shown.some((project) => project.id === id && project.name === name))) {
    throw new BoardRuleError('changed', 'These projects were changed in the meantime. Look at the list again');
  }
  if (confirmed.length > 0) requireAllReadable(workspace);
  if (confirmed.length > 0) await workspace.directory.sign(Object.fromEntries(confirmed.map(({ id }) => [id, 'plain'])), Object.fromEntries(confirmed.map(({ id, name }) => [id, name])));
  await workspace.directory.settled(shown.map(({ id }) => id));
}
