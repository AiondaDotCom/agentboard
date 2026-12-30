import { BoardRuleError } from '../../src/e2e/board.js';
import type { Member } from '../../src/e2e/entry.js';
import { keyId } from '../../src/e2e/keys.js';
import { message, MessageError, type Message } from './message.js';
import { listOf, nameOf } from './owner-projects.js';
import { Project, type Workspace } from './project.js';
import { waitingProjects } from './restore.js';

/** One agent, for the owner to choose its projects. */
export interface AgentProjectsView {
  readonly id: string;
  /** Why it cannot be added anywhere at the moment. It can still be removed. */
  readonly problem: Message | null;
  /** Without any project it can still be added again here, without a new code. */
  readonly stays: boolean;
  readonly projects: readonly {
    readonly id: string; readonly name: string; readonly member: boolean; readonly deleted: boolean;
    /** Why its members cannot be changed at the moment. */
    readonly problem: Message | null;
  }[];
}

/** Of the agents the server lets in. It says nothing about their keys, those are only taken from what the owner has signed. */
interface ServerAgent { readonly id: string; readonly paired: boolean; readonly suspended?: true; readonly blocked?: unknown }

interface Known {
  readonly projects: readonly Project[];
  readonly waiting: ReadonlySet<string>;
  readonly unreadable: readonly string[];
  readonly server: readonly ServerAgent[];
}

/** All projects, and which of them cannot be read. For those that wait for the owner, the copies here have to do: the server has older ones or none. */
export async function readProjects(workspace: Workspace, waiting: ReadonlySet<string>): Promise<{ projects: Project[]; unreadable: string[] }> {
  const { api, identity, problems, store } = workspace;
  if (waiting.size === 0) {
    const projects = await workspace.refresh();
    return { projects, unreadable: [...problems.keys()].filter((id) => id !== 'project-directory') };
  }
  const unreadable: string[] = [];
  const opened = (await workspace.ids()).all.map(async (id) => (waiting.has(id) ? new Project(id, identity, api, store)
    : workspace.open(id).catch(() => { unreadable.push(id); return null; })));
  const projects = (await Promise.all(opened)).filter((project) => project !== null && (waiting.has(project.id) || !project.state.purged)) as Project[];
  return { projects, unreadable };
}

/**
 * Agents the owner has already paired. Everything about them was signed by the
 * owner, but not which key is the newest: the server decides about the order.
 * So an agent with two keys is in `ambiguous` and gets no access.
 */
export function knownAgents(workspace: Workspace, projects: readonly Project[]): { known: Member[]; ambiguous: Member[] } {
  const membersOf = (some: readonly Project[]): Member[] => some.flatMap(({ state }) => state.members.filter((member) => member.computer !== true));
  const keys = new Map<string, Set<string>>();
  // The trash counts as well: an old key may only be left there
  for (const { agentId, keys: publicKeys } of [...workspace.prepared.list(), ...membersOf(projects)]) keys.set(agentId, (keys.get(agentId) ?? new Set()).add(keyId(publicKeys)));
  const agents = [...new Map([...workspace.preparedAgents(), ...membersOf(projects.filter(({ state }) => state.deleted === null))].map((member) => [member.agentId, member])).values()];
  const isClear = ({ agentId }: Member): boolean => keys.get(agentId)?.size === 1;
  return { known: agents.filter(isClear), ambiguous: agents.filter((member) => !isClear(member)) };
}

const isMember = ({ state }: Project, agentId: string): boolean => state.members.some((member) => member.agentId === agentId && member.computer !== true);

/** Adds paired agents to further projects and removes them from single ones. Their keys and their pairing stay as they are. */
export class AgentProjects {
  constructor(private readonly workspace: Workspace) {}

  async view(): Promise<AgentProjectsView[]> {
    const known = await this.load();
    const projects = [...known.projects].sort((a, b) => nameOf(a).localeCompare(nameOf(b)));
    const ids = new Set([...projects.flatMap(({ state }) => state.members.filter(({ computer }) => computer !== true)), ...this.workspace.preparedAgents()].map(({ agentId }) => agentId));
    return [...ids].map((id) => {
      const agent = this.agentOf(known, id);
      return {
        id, problem: 'text' in agent ? agent : null, stays: this.workspace.staysPrepared(id),
        // One in the trash comes back with its members
        projects: projects.filter((project) => project.state.deleted === null || isMember(project, id)).map((project) => (
          { id: project.id, name: nameOf(project), member: isMember(project, id), deleted: project.state.deleted !== null, problem: this.problemOf(known, project) })),
      };
    });
  }

  /** Goes on after an error and says at the end what was changed and what was not. Doing it again finishes the rest. */
  async change(agentId: string, add: readonly string[], remove: readonly string[]): Promise<void> {
    const known = await this.load();
    const agent = add.length === 0 ? undefined : this.agentOf(known, agentId);
    if (agent !== undefined && 'text' in agent) throw new MessageError(message('Nothing was changed.'), agent);
    const changed: Project[] = [];
    const failed: Message[] = [];
    const attempt = async (id: string, work: (project: Project) => Promise<void>): Promise<void> => {
      const project = known.projects.find((each) => each.id === id);
      try {
        if (project === undefined) throw new BoardRuleError('not_found', 'Project not found');
        const problem = this.problemOf(known, project);
        if (problem !== null) throw new MessageError(problem);
        await work(project);
        changed.push(project);
      } catch (error) {
        failed.push(message('"{name}" ({id}): {reason}', { name: project === undefined ? id : nameOf(project), id, reason: [(error as Error).message] }));
      }
    };
    // First what takes access away
    for (const id of remove) await attempt(id, (project) => this.remove(project, agentId));
    if (agent !== undefined) for (const id of add) await attempt(id, (project) => this.add(project, agent));
    if (failed.length === 0) return;
    throw new MessageError(
      ...(changed.length === 0 ? [] : [message('These projects were changed: {projects}', { projects: listOf(changed) })]),
      message('These projects were not changed, or it is not certain. Save again to repeat it:'), ...failed,
    );
  }

  private async add(project: Project, agent: Member): Promise<void> {
    if (project.state.deleted !== null) throw new BoardRuleError('not_found', 'Project not found');
    await project.changeMembers((members) => {
      const present = members.find(({ agentId }) => agentId === agent.agentId);
      if (present === undefined) return [...members, agent];
      // Paired again on another computer since this was loaded
      if (keyId(present.keys) !== keyId(agent.keys)) throw new BoardRuleError('changed', 'This agent got another key in the meantime');
      return null;
    });
  }

  private async remove(project: Project, agentId: string): Promise<void> {
    const removed: string[] = [];
    await project.changeMembers((members) => {
      const isGone = (member: Member): boolean => member.agentId === agentId && member.computer !== true;
      // Again after another computer was faster: that one may have removed the agent
      removed.splice(0, removed.length, ...members.filter(isGone).map(({ keys }) => keyId(keys)));
      return removed.length === 0 ? null : members.filter((member) => !isGone(member));
    });
    for (const key of removed) this.workspace.keepPrepared(agentId, key, project);
  }

  private async load(): Promise<Known> {
    const waiting = await waitingProjects(this.workspace);
    const { projects, unreadable } = await readProjects(this.workspace, waiting);
    await this.workspace.directory.load();
    const { unseen } = await this.workspace.ids();
    const missing = unreadable.filter((id) => !this.workspace.directory.isGivenUp(id));
    return { projects, waiting, unreadable: [...missing, ...unseen], server: await this.workspace.api.call<ServerAgent[]>('GET', '/agents') };
  }

  /** The keys of the agent, or why it is not certain which ones they are. */
  private agentOf({ projects, waiting, unreadable, server }: Known, id: string): Member | Message {
    if (unreadable.length > 0) return message('These encrypted projects cannot be read at the moment: {projects}. One of them could contain another key of this agent, so it cannot be added to projects now. Try again later.', { projects: unreadable.join(', ') });
    if (waiting.size > 0) return message('These projects wait until you finish the restore of the server: {projects}. Until then, no agent can be added to projects this way.', { projects: listOf(projects.filter((project) => waiting.has(project.id))) });
    const outdated = projects.filter(({ isOutdated }) => isOutdated);
    if (outdated.length > 0) return message('These projects still belong to the earlier owner keys: {projects}. Whoever has those keys could have added an agent there. First change all projects to the new keys, under "Owner keys and computers".', { projects: listOf(outdated) });
    const { known, ambiguous } = knownAgents(this.workspace, projects);
    if (ambiguous.some(({ agentId }) => agentId === id)) return message('This agent has two different keys in your projects. One of them may be outdated or stolen, so it cannot be added to projects. Invite it again with a new code, or remove it from all projects.');
    const access = server.find((agent) => agent.id === id);
    if (access?.blocked !== undefined) return message('The server has blocked this agent, because there seem to be two copies of it. Remove it from all projects and invite it again with a new code.');
    const agent = known.find(({ agentId }) => agentId === id);
    if (agent === undefined || access?.paired !== true || access.suspended === true) return message('This agent has no access any more. Invite it again with a new code.');
    return agent;
  }

  private problemOf({ waiting }: Known, { id, isOutdated, state }: Project): Message | null {
    if (waiting.has(id)) return message('Waits until you finish the restore of the server');
    if (isOutdated) return message('Still belongs to the earlier owner keys. First change it under "Owner keys and computers"');
    // Its tickets were assigned to the members of the start
    if (state.takeover?.status === 'running') return message('Is still being taken over. First release or reject the takeover');
    return null;
  }
}
