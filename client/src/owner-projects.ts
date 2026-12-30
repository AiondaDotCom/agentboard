import { fingerprint, keyId } from '../../src/e2e/keys.js';
import { BoardRuleError } from '../../src/e2e/board.js';
import type { ChainHead, Member } from '../../src/e2e/entry.js';
import { disputedOf, disputedViews, type DisputedView } from './disputed.js';
import { message, MessageError } from './message.js';
import { textOf, type Project, type Workspace } from './project.js';
import { titlesOf } from './reading.js';

/** Someone who can read a project, as the owner compares them. */
export interface MemberView {
  /** Full key id, to confirm exactly this key. */
  readonly key: string;
  readonly id: string; readonly name: string; readonly fingerprint: string; readonly computer: boolean;
  /** The same id had another key before. Somebody with the old owner key could have exchanged it. */
  readonly changedKey: boolean;
}

export interface ProjectStatus {
  readonly id: string; readonly name: string;
  /** Still belongs to the earlier keys of the owner. */
  readonly open: boolean;
  readonly deleted: boolean;
  /** Removed for good, with the earlier keys. The owner only confirms that. */
  readonly purged: boolean;
  /** What was removed for good with the earlier keys and is still on this computer: ids of tickets, or of the project. */
  readonly heldBack: readonly string[];
  /** Signed with the earlier keys: the owner confirms each of them with the project. From the checked copy, whatever the server says. */
  readonly disputed: readonly DisputedView[];
  /** The server does not list it, this computer knows it. */
  readonly hidden: boolean;
  readonly head: ChainHead | null;
  readonly members: readonly MemberView[];
  readonly problem: string | null;
}

export interface ComputerView { readonly id: string; readonly name: string; readonly fingerprint: string; readonly current: boolean; readonly projects: number }

export interface OwnerStatus {
  readonly fingerprint: string;
  readonly formerFingerprints: readonly string[];
  readonly projects: readonly ProjectStatus[];
  readonly computers: readonly ComputerView[];
}

/** Somebody could not be removed there. */
interface Left { readonly id: string; readonly name: string; readonly reason: string }

const unreadable = 'Unreadable project';

function membersOf({ state }: Project): MemberView[] {
  return state.members.map(({ agentId, name, keys, computer }) => {
    const key = keyId(keys);
    const changedKey = [...state.authors].some(([other, author]) => author.agentId === agentId && other !== key);
    return { key, id: agentId, name, fingerprint: fingerprint(keys), computer: computer === true, changedKey };
  });
}

export const nameOf = (project: Project): string => textOf(project.state.texts['name']);

/** What was deleted has its title only in the history. */
function disputedIn({ identity }: Workspace, { entries, past }: Project): DisputedView[] {
  if (disputedOf(entries, identity.owner).length === 0) return [];
  const { changes } = past.read(entries);
  const titles = titlesOf(changes);
  return disputedViews(entries, identity.owner, ({ seq }) => new Set(changes.filter((change) => change.seq === seq && change.kind === 'ticket.purge').map(({ objectId }) => objectId)), (ticketId) => titles.get(ticketId) ?? ticketId);
}

/** For a message. The id tells projects with the same name apart. */
export const listOf = (projects: readonly Project[]): string => projects.map((project) => `"${nameOf(project)}" (${project.id})`).join(', ');

/**
 * All projects, each on its own: one that is hidden or broken must neither stop
 * the others nor disappear from the list. What is left to do follows from the
 * chains alone, so any computer of the owner can continue.
 */
export async function ownerStatus(workspace: Workspace): Promise<OwnerStatus> {
  const { listed, all } = await workspace.ids();
  const { owner, former = [], computer } = workspace.identity;
  const projects: ProjectStatus[] = [];
  const computers = new Map<string, ComputerView>();
  for (const id of all) {
    const hidden = !listed.has(id);
    let project: Project;
    try {
      project = await workspace.open(id);
    } catch (error) {
      projects.push({ id, name: unreadable, open: !workspace.directory.isGivenUp(id), deleted: false, purged: false, heldBack: [], disputed: [], hidden, head: null, members: [], problem: (error as Error).message });
      continue;
    }
    const { purged, deleted } = project.state;
    if (purged && !project.isOutdated) continue;
    const members = purged ? [] : membersOf(project);
    projects.push({ id, name: purged ? 'Removed for good' : nameOf(project), open: project.isOutdated, deleted: deleted !== null, purged, heldBack: project.heldBack(), disputed: disputedIn(workspace, project), hidden, head: project.state.head, members, problem: null });
    for (const member of members.filter((each) => each.computer)) {
      const known = computers.get(member.key);
      computers.set(member.key, { id: member.id, name: member.name, fingerprint: member.fingerprint, current: computer !== undefined && keyId(computer.keys.publicKeys) === member.key, projects: (known?.projects ?? 0) + 1 });
    }
  }
  return { fingerprint: fingerprint(owner), formerFingerprints: former.map(fingerprint), projects, computers: [...computers.values()] };
}

/** Removes members everywhere and goes on after an error. Returns the projects in which they may still be. */
async function removeMembers(workspace: Workspace, isRemoved: (member: Member) => boolean): Promise<Left[]> {
  const left: Left[] = [];
  await workspace.directory.load();
  const { all, unseen } = await workspace.ids();
  for (const id of [...all, ...unseen]) {
    let name = unreadable;
    try {
      const project = await workspace.open(id);
      if (project.state.purged) continue;
      name = nameOf(project);
      await project.changeMembers((members) => (members.some(isRemoved) ? members.filter((member) => !isRemoved(member)) : null));
    } catch (error) {
      left.push({ id, name, reason: (error as Error).message });
    }
  }
  return left;
}

/** Locks a computer out of everything that is written from now on. Doing it again finishes an interrupted attempt. */
export async function removeComputer(workspace: Workspace, id: string): Promise<void> {
  if (workspace.identity.computer?.id === id) throw new BoardRuleError('invalid', 'This is the computer you are using. Remove it from another one');
  const left = await removeMembers(workspace, (member) => member.computer === true && member.agentId === id);
  if (left.length > 0) throw new BoardRuleError('changed', `The computer is still in some projects. ${left.map((project) => `${project.id}: ${project.reason}`).join('. ')}`);
}

/** The same for an agent, which is also no longer prepared here. */
export async function removeAgent(workspace: Workspace, id: string): Promise<void> {
  workspace.prepared.remove(id);
  const left = await removeMembers(workspace, (member) => member.agentId === id);
  if (left.length === 0) return;
  throw new MessageError(
    message('The agent was removed from all other projects, but may still have access to these:'),
    ...left.map((project) => message('"{name}" ({id}): {reason}', { name: project.name, id: project.id, reason: [project.reason] })),
  );
}
