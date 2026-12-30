import { E2eError } from './encoding.js';

/**
 * Which projects the owner knows, and how each one is kept. Signed by the owner, so
 * that no server can show an encrypted project as readable or invent a readable twin.
 * `deleted`: a readable project that was removed for good after its takeover. Says neither
 * its name nor where work goes on. Every client forgets what it still has of it.
 */
export type ProjectMode = 'plain' | 'encrypted' | 'deleted';

/**
 * After a restore of the server. `uncheckable`: the first member list of this
 * project is gone, so nothing waits for it. `givenUp`: the same, and it was the
 * target of a takeover of the old project `of`, which can be changed again.
 * `target`: this old project was released twice, and `of` is where work goes on.
 */
export interface Decided { readonly as: 'uncheckable' | 'givenUp' | 'target'; readonly of: string | null }

export interface ProjectDirectory {
  readonly v: 1;
  /** Key id of the owner who signed it. */
  readonly owner: string;
  /** Counts up with every change. */
  readonly version: number;
  readonly projects: Readonly<Record<string, ProjectMode>>;
  /** Under which name the owner allowed a readable project. A server could rename one to pass it off as another. */
  readonly names?: Readonly<Record<string, string>>;
  /** What the owner has decided outside of a project, because it cannot be decided inside. Left out if there is nothing. */
  readonly decided?: Readonly<Record<string, Decided>>;
}

export const DIRECTORY_PURPOSE = 'project-directory';
export const PROJECT_ID = /^[A-Za-z0-9_-]{8,64}$/;
const MODES: readonly ProjectMode[] = ['plain', 'encrypted', 'deleted'];
const MAX_PROJECTS = 10_000;
const MAX_NAME = 1000;
const sorted = <T>(entries: [string, T][]): Record<string, T> => Object.fromEntries(entries.sort(([a], [b]) => (a < b ? -1 : 1)));

/** Checks everything and drops what is unknown. */
export function parseDirectory(value: unknown): ProjectDirectory {
  const { v, owner, version, projects, names = {}, decided } = (value ?? {}) as Record<string, unknown>;
  if (v !== 1) throw new E2eError('Unknown version of the project directory');
  if (typeof owner !== 'string' || !/^[0-9a-f]{64}$/.test(owner)) throw new E2eError('The project directory names no owner');
  if (!Number.isSafeInteger(version) || (version as number) < 1) throw new E2eError('The project directory has no valid number');
  if (typeof projects !== 'object' || projects === null) throw new E2eError('The project directory has no projects');
  const entries = Object.entries(projects as Record<string, unknown>);
  if (entries.length > MAX_PROJECTS) throw new E2eError('The project directory is too large');
  for (const [id, mode] of entries) {
    if (!PROJECT_ID.test(id) || !MODES.includes(mode as ProjectMode)) throw new E2eError('The project directory has an invalid entry');
  }
  if (typeof names !== 'object' || names === null) throw new E2eError('The project directory has invalid names');
  const named = Object.entries(names as Record<string, unknown>);
  for (const [id, name] of named) {
    if ((projects as Record<string, unknown>)[id] !== 'plain' || typeof name !== 'string' || name.length > MAX_NAME) throw new E2eError('The project directory has an invalid name');
  }
  return { v, owner, version: version as number, projects: sorted(entries) as Record<string, ProjectMode>, ...(named.length === 0 ? {} : { names: sorted(named) as Record<string, string> }), ...(decided === undefined ? {} : { decided: parseDecided(decided) }) };
}

function parseDecided(value: unknown): Record<string, Decided> {
  const entries = Object.entries((value ?? {}) as Record<string, unknown>).map(([id, given]): [string, Decided] => {
    const { as, of } = (given ?? {}) as Record<string, unknown>;
    const isValid = as === 'uncheckable' ? of === null : (as === 'givenUp' || as === 'target') && typeof of === 'string' && PROJECT_ID.test(of);
    if (!PROJECT_ID.test(id) || !isValid) throw new E2eError('The project directory has an invalid decision');
    return [id, { as: as as Decided['as'], of: of as string | null }];
  });
  if (entries.length === 0 || entries.length > MAX_PROJECTS) throw new E2eError('The project directory has an invalid list of decisions');
  return Object.fromEntries(entries.sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** An encrypted project stays encrypted for good, and a deleted one deleted. A readable one may be withdrawn. */
export function downgraded(before: ProjectDirectory, after: ProjectDirectory): string[] {
  return Object.keys(before.projects).filter((id) => before.projects[id] !== 'plain' && after.projects[id] !== before.projects[id]);
}

/** Such a decision stays, also when a copy of the project turns up. Only the target of an old project can be chosen again. */
export function takenBack(before: ProjectDirectory, after: ProjectDirectory): string[] {
  return Object.entries(before.decided ?? {}).filter(([id, { as, of }]) => {
    const now = after.decided?.[id];
    return as === 'givenUp' ? now?.as !== as || now.of !== of : as === 'target' ? now?.as !== as : now === undefined || now.as === 'target';
  }).map(([id]) => id);
}
