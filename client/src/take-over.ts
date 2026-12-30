import { createHash, randomBytes } from 'node:crypto';
import type { SourceTicket, TakeoverSource } from '../../src/e2e/takeover-source.js';
import { keyId } from '../../src/e2e/keys.js';
import { BoardRuleError, ORIGIN } from '../../src/e2e/board.js';
import type { Decided } from '../../src/e2e/directory.js';
import type { ChainHead, Member } from '../../src/e2e/entry.js';
import { releaseTakeover } from '../../src/e2e/history.js';
import { ServerError } from './api.js';
import { message, MessageError, type Message } from './message.js';
import { readIfThere, readSource } from './only-there.js';
import { listOf } from './owner-projects.js';
import { ownValue } from './own-value.js';
import { textOf, type Project, type Workspace } from './project.js';
import { leftOut } from './save-copy.js';
import { attachmentIds, filesIn, isSameFile, loadFiles, parse, readFile, type PlannedItem, type SourceFile } from './take-over-attachments.js';
import { countFor, mixed } from './take-over-parts.js';
import { findRest, saveRest, type Files, type Rest, type Saved } from './take-over-rest.js';
import { blockers, commentIds, contestedGroups, holderOf, newId, originOfProject, TakeoverPlan, type ProjectOrigin } from './take-over-plan.js';

/** `label`: the name is a text of the program, which the board translates. */
export interface Option { readonly id: string; readonly name: string; readonly label?: true }
/** How the owner is asked. The command line has one, the board and tests have others. */
export interface Dialog {
  say(...messages: readonly Message[]): void;
  /** `action` names what happens after a yes. */
  confirm(question: Message, action: string): Promise<boolean>;
  /** Returns the id of the chosen option. */
  choose(question: Message, options: readonly Option[]): Promise<string>;
  /** Returns the ids of those who get access. `isInvolved`: has written or is assigned to tickets. */
  chooseMembers(question: Message, agents: readonly (Option & { readonly isInvolved: boolean })[]): Promise<readonly string[]>;
  /** Called between two steps. May throw to stop there. */
  progress(done: number, total: number): void;
}

const LEFT_BEHIND = message('Readable copies stay in older backups and logs of the server. Whether those are kept or deleted is up to whoever runs it.');
/** Lines of one error. */
const MOST_SHOWN = 20;

/** Members from before the restore who are none any more. Whoever joined after the backup is not known here. */
function missingAgents({ state: { authors, members: present } }: Project): Message[] {
  const members = new Set(present.map(({ agentId }) => agentId));
  const names = new Map([...authors.values()].flatMap(({ agentId, name, computer }) => (agentId === null || computer === true || members.has(agentId) ? [] : [[agentId, name] as const])));
  return names.size === 0 ? [] : [message('These agents could work on it before and are not set up again: {names}', { names: [...names.values()].join(', ') })];
}

/**
 * Takes over a readable project into a new encrypted one, for the owner. How far
 * it is follows from the chain of the new project, so `run` can be repeated after
 * any interruption, also on another computer or twice at once.
 * After a restored backup, the server refuses everything until the closing entry,
 * and a takeover it had interrupted can only be rejected.
 */
export class TakeOver {
  private projects: Project[] = [];
  /** Checks what was saved from the old project once more, and adds what is missing. */
  private saveAgain: (() => Promise<Saved>) | undefined;

  constructor(private readonly workspace: Workspace, private readonly sourceId: string, private readonly dialog: Dialog) {}

  /** Starts or continues. Ends with the release, or earlier if the owner says no. */
  async run(): Promise<void> {
    const project = await this.find() ?? await this.start();
    if (project === null) return;
    if (project.state.takeover?.status === 'released') { this.sayReleased(project); return; }
    if (project.state.takeover?.interrupted === true) throw new MessageError(message('A backup of the server was restored during this takeover, so it cannot be continued. Reject it and start again.'));
    await this.transfer(project);
    await this.release(project);
  }

  /** Ends the takeover without a result. The old project can be changed again. */
  async reject(): Promise<void> {
    const project = await this.require('running');
    // Exactly what is compared now
    const { head } = project.state;
    if (project.state.takeover?.interrupted === true) this.dialog.say(...await this.leftOnlyThere(project), ...missingAgents(project));
    if (!await this.dialog.confirm(message('Reject the takeover? The old project can be changed again. The new one is hidden and cannot be restored'), 'Reject')) return;
    await project.rejectTakeover(head);
    if (project.state.takeover?.status !== 'rejected') throw new MessageError(message('The takeover was released in the meantime'));
    this.dialog.say(message('Rejected. The new project {id} is in the trash, where you can delete it for good.', { id: project.id }));
  }

  /** The restored old project can be older than the copy. Rejecting would hide what only the new one has. */
  private async leftOnlyThere(project: Project): Promise<Message[]> {
    const advice = message('Work from after the backup can still be on computers of agents that are not set up again. It appears with the lost changes when they return.');
    try {
      if (await this.readIfThere() === null) return [message('The old project does not exist any more. Rejecting hides everything the new one has. It stays in the trash. If you delete it for good there, you can bring it into another new project first.'), advice];
      const members = new Set(project.state.members.map((member) => member.agentId));
      const differences = new TakeoverPlan(await this.read(), originOfProject(project), members).differences(released(project));
      if (differences.length === 0) return [advice];
      return [message('The old and the new project differ. What only the new one has is hidden by rejecting. You can bring it into another new project from the page about the restored backup:'), ...differences.slice(0, MOST_SHOWN), advice];
    } catch (error) {
      return [message('The two projects cannot be compared: {reason}', { reason: (error as Error).message }), advice];
    }
  }

  /** Deletes the archive for good, with its history. */
  async deleteSource(askAdminKey: () => Promise<string>): Promise<void> {
    const project = await this.require('released');
    const { purged } = project.state;
    requireVisible(project);
    // The last chance to notice that the server does not have everything
    const { hash } = await this.workspace.readAgain(project.id, ({ state }) => state.head);
    if (hash !== project.state.head.hash) throw new MessageError(message('The new project was changed in the meantime. Nothing was deleted. Start again.'));
    if (project.state.takeover?.sourceDeleted === true) this.dialog.say(message('You have already decided to delete the old project. If it exists again, a backup was probably restored.'));
    this.dialog.say(message(purged ? 'This deletes the old project {old} for good, with its tickets, comments, drafts and its whole history. The new project {id} was already deleted for good, so nothing of it is left there.'
      : 'This deletes the old project {old} for good, with its tickets, comments, drafts and its whole history. Only the state at the takeover exists in the new project {id}.', { old: this.sourceId, id: project.id }), LEFT_BEHIND);
    // Always, also when it was decided before: a restored backup can have ended the write protection
    const compared = await this.compare(project);
    if (!await this.settleRest(project, compared)) { this.dialog.say(message('Nothing was deleted.')); return; }
    if (!await this.dialog.confirm(message('Delete the old project for good? This cannot be undone'), 'Delete for good')) return;
    const adminKey = await askAdminKey();
    const wiped = await this.deleteCompared(project, compared, adminKey);
    // If this does not work now, it is made up for with the next refresh
    await this.workspace.signDirectory();
    this.dialog.say(message(wiped ? 'Deleted for good.' : 'Deleted. The server was busy and removes the last traces from its database file later.'));
  }

  /** Both projects as they are now, with every file of the old one. */
  private async compare(project: Project): Promise<Compared> {
    await project.sync();
    const { head } = project.state;
    const progress = (done: number, total: number): void => { this.dialog.progress(done, total); };
    const source = await this.readIfThere();
    const { read, digests } = await loadFiles(filesIn(source?.tickets ?? []), (file) => this.readFile(file), progress);
    const files: Files = { read, progress };
    const rest = source === null ? { project: [], tickets: [] } : await findRest(project, source, files);
    return { head, source, files, rest, digest: createHash('sha256').update(JSON.stringify([source, digests, rest])).digest('hex') };
  }

  /** Compares once more. Work in the new project may go on meanwhile, as long as it takes nothing away. */
  private async deleteCompared(project: Project, { digest }: Compared, adminKey: string): Promise<boolean> {
    for (let attempt = 1; ; attempt++) {
      const now = await this.compare(project);
      requireVisible(project);
      if (now.digest !== digest) throw new MessageError(message('One of the two projects was changed since the comparison. Nothing was deleted. Start again to compare them once more.'));
      // The server deletes only if both projects are still as they were checked here
      const saved = await this.saveAgain?.();
      try {
        return await project.deleteSource(adminKey, now.head, saved);
      } catch (error) {
        const isChanged = error instanceof BoardRuleError ? error.code === 'changed' : error instanceof ServerError && error.code === 'saved_copy_changed';
        if (!isChanged || attempt === 5) throw error;
      }
    }
  }

  /** Names what the old project contains beyond the takeover, and lets the owner decide. False: nothing may be deleted. */
  private async settleRest(project: Project, { source, files, rest }: Compared): Promise<boolean> {
    if (source === null) return true;
    if (rest.project.length + rest.tickets.length === 0) return true;
    this.dialog.say(
      message('The old project contains something the takeover does not have, or that cannot be compared. If it is new, a backup was probably restored and somebody has worked in the old project since:'),
      ...rest.project, ...rest.tickets.flatMap(({ messages }) => messages),
    );
    const all = rest.tickets.map(({ ticket }) => ticket);
    const choice = await this.dialog.choose(message('What should happen to it before the old project is deleted?'), [
      { id: 'save', name: 'Save all of it in a new encrypted project', label: true },
      { id: 'give-up', name: 'Give up all of it', label: true },
      ...(all.length > 1 ? [{ id: 'each', name: 'Decide about each ticket', label: true } as const] : []),
      { id: 'stop', name: 'Stop and delete nothing', label: true },
    ]);
    if (choice === 'stop') return false;
    const kept = choice === 'save' ? all : choice === 'each' ? await this.chooseKept(all) : [];
    if (choice === 'save' || kept.length > 0) {
      const { notes, pairs } = this.dependenciesOf(project, source, kept);
      let place: string | undefined;
      this.saveAgain = async (): Promise<Saved> => {
        const saved = await saveRest(this.workspace, { ...source, tickets: kept }, files, notes);
        // Another one if something was deleted for good in the first
        if (saved.id !== place) this.dialog.say(message('Saved in the new encrypted project {id}. Only you have access to it. Add the agents that are to work there', { id: saved.id }));
        place = saved.id;
        return saved;
      };
      await this.saveAgain();
      this.dialog.say(...(pairs.length === 0 ? [] : [message('Some of these tickets depend on tickets that were not saved with them. A comment there names them: {pairs}', { pairs: pairs.join(', ') })]));
      if (kept.length === all.length) return true;
    }
    const lost = all.filter((ticket) => !kept.includes(ticket));
    if (lost.length > 0) this.dialog.say(message('You give up: {tickets}', { tickets: lost.map(({ id, title }) => `${id} "${title}"`).join(', ') }));
    return this.dialog.confirm(message('Give this up for good? It may exist nowhere else'), 'Give up');
  }

  /** What the saved tickets depend on and what stays behind. In the new project of the takeover it has another id. */
  private dependenciesOf({ id: projectId, state }: Project, source: TakeoverSource, kept: readonly SourceTicket[]): { notes: Map<string, string>; pairs: string[] } {
    const notes = new Map<string, string>();
    const pairs: string[] = [];
    const seed = (parse(textOf(state.texts[ORIGIN])) as ProjectOrigin | null)?.seed;
    for (const ticket of kept) {
      const others = leftOut({ ...source, tickets: kept }, ticket);
      if (others.length === 0) continue;
      const placeOf = (id: string): string => {
        const taken = seed === undefined ? '' : newId(seed, 'ticket', id);
        return state.tickets.has(taken) ? `${id} (${taken} in project ${projectId})` : id;
      };
      notes.set(ticket.id, `Depends on tickets that were not saved with it: ${others.map(placeOf).join(', ')}.`);
      pairs.push(...others.map((id) => `${ticket.id} "${ticket.title}" → ${id} "${source.tickets.find((each) => each.id === id)?.title ?? ''}"`));
    }
    return { notes, pairs };
  }

  private async chooseKept(tickets: readonly SourceTicket[]): Promise<SourceTicket[]> {
    const kept: SourceTicket[] = [];
    for (const ticket of tickets) {
      const choice = await this.dialog.choose(message('Ticket {id} "{title}"', { id: ticket.id, title: ticket.title }), [{ id: 'save', name: 'Save', label: true }, { id: 'give-up', name: 'Give up', label: true }]);
      if (choice === 'save') kept.push(ticket);
    }
    return kept;
  }

  // ---- Steps ----

  /** The takeover of this project that was not rejected. Only the chain counts, not what the server says. */
  private async find(isPurgedToo = false): Promise<Project | undefined> {
    if (this.workspace.identity.role !== 'owner') throw new BoardRuleError('forbidden', 'Only the owner can take over a project');
    this.projects = await this.workspace.refresh();
    return targetOf([...this.projects, ...(isPurgedToo ? this.workspace.purged : [])], this.sourceId, this.workspace.directory.decided);
  }

  private async require(status: 'running' | 'released'): Promise<Project> {
    const project = await this.find(status === 'released');
    if (project === undefined) throw new MessageError(message('This project is not being taken over'));
    if (project.state.takeover?.status !== status) {
      throw new MessageError(message(status === 'running' ? 'The takeover was already released and cannot be rejected anymore' : 'Release the takeover first'));
    }
    return project;
  }

  private readIfThere(): Promise<TakeoverSource | null> { return readIfThere(this.workspace.api, this.sourceId); }

  private async read(): Promise<TakeoverSource> {
    const source = await readSource(this.workspace.api, this.sourceId);
    const problems = blockers(source);
    if (problems.length > 0) throw new MessageError(message('This project cannot be taken over:'), ...problems);
    return source;
  }

  /** Shows what will happen. Nothing is changed before the owner agrees. */
  private async start(): Promise<Project | null> {
    const source = await this.read();
    if (source.takenOverBy !== null) throw new MessageError(message('The server names the encrypted project {id} for this one, but it cannot be opened here', { id: source.takenOverBy }));
    const { name, description } = source.project;
    this.dialog.say(message('"{name}" contains:', { name }), summary(source));
    const members = await this.chooseMembers(source);
    const ids = new Set(members.map((member) => member.agentId));
    const plan = await this.plan(source, { id: this.sourceId, seed: randomBytes(32).toString('hex'), tickets: source.tickets.map((ticket) => ticket.id), attachments: source.tickets.flatMap(attachmentIds), comments: source.tickets.flatMap(commentIds), groups: {} }, ids);
    this.dialog.say(
      message('Make a backup of the server first, and check that it can be restored.'),
      message('The old project becomes read-only for everyone until you release or reject the takeover.'),
      message('Its current state is encrypted on this computer and copied to a new project with new ids. The history of the tickets and the instructions of the columns are copied as well. Of drafts and process diagrams only the latest version is copied.'),
      message('Comments, drafts and earlier changes keep the name of their author and the time as information, but you sign them. Reviews and approvals of drafts are only mentioned. They do not count in the new project.'),
      members.length === 0 ? message('Only you have access to the new project. You can invite agents later.') : message('Members of the new project: {names}. You can invite more later.', { names: members.map((member) => member.name).join(', ') }),
      ...this.listReleased(plan),
      message('Then everything is compared, and you decide about the release.'),
      LEFT_BEHIND,
    );
    if (!await this.dialog.confirm(message('Make the old project read-only and start?'), 'Start')) { this.dialog.say(message('Nothing was changed.')); return null; }
    const items = await this.withFiles(plan.items(), 1);
    if (plan.isTooLarge(plan.boardOf(items, this.workspace.identity.owner))) throw new MessageError(message('It has more than one encrypted project can hold. Delete old tickets for good first'));
    // The first entry has the size of all others, so that it tells nothing either. The number itself needs a few characters more
    const blocks = countFor(items, { ...plan.startTexts(), blocks: Number.MAX_SAFE_INTEGER });
    return this.workspace.create(name, description, plan.columns(), members, { source: this.sourceId, origin: JSON.stringify({ ...plan.origin, blocks } satisfies ProjectOrigin), count: blocks });
  }

  /** `steps`: how many such rounds the progress is about. */
  private async withFiles(items: readonly PlannedItem[], steps: number): Promise<PlannedItem[]> {
    const all: PlannedItem[] = [];
    for (const [index, item] of items.entries()) {
      this.dialog.progress(index, steps * items.length);
      all.push(item.source === undefined ? item : { ...item, file: await this.readFile(item.source) });
    }
    return all;
  }

  private async transfer(project: Project): Promise<void> {
    // Read again: only now nobody can change it anymore
    const plan = await this.planFor(project);
    const items = plan.items();
    if (project.notTaken(items).length === 0) return;
    this.dialog.say(message('Transferring. If this is interrupted, continue the takeover later. Nothing is copied twice.'));
    // Everything before the first entry, also what is there already: the time of a request could tell the server what an entry is about
    const all = await this.withFiles(items, 2);
    const { parts, count } = mixed(all, project.notTaken(all), plan.origin.seed, plan.origin.blocks);
    for (const [index, part] of parts.entries()) {
      this.dialog.progress(parts.length + index, 2 * parts.length);
      await project.addTakenOver(part, count);
    }
  }

  private async release(project: Project): Promise<void> {
    // Both from the server and not from memory: this is what will be left
    const plan = await this.planFor(project);
    this.dialog.say(message('Comparing both projects, read from the server again.'));
    const files = plan.items().filter(({ source }) => source !== undefined);
    const { differences, head, isTooLarge = false } = await this.workspace.readAgain(project.id, async (running) => {
      const { head: last } = running.state;
      // The same calculation as on every other computer once it is released
      let copy: Project;
      try {
        copy = released(running);
      } catch (error) {
        return { differences: [message((error as Error).message)], head: last };
      }
      const found = plan.differences(copy);
      // Only what is complete has files to compare
      for (const [index, item] of (found.length > 0 ? [] : files).entries()) {
        this.dialog.progress(index, files.length);
        if (!await isSameFile(copy, item, (source) => this.readFile(source))) {
          const { draftId, screenshot } = item.source as SourceFile;
          found.push(screenshot === undefined ? message('The content of the HTML draft {id} differs', { id: draftId }) : message('The image of the screenshot {id} differs', { id: screenshot.id }));
        }
      }
      return { differences: found, head: last, isTooLarge: plan.isTooLarge(copy.state) };
    });
    if (isTooLarge) throw new MessageError(message('The new project has more than one encrypted project can hold, so it cannot be released. Reject the takeover, delete old tickets for good and start again'));
    if (differences.length > 0) {
      const shown = differences.slice(0, MOST_SHOWN);
      throw new MessageError(
        message('The new project is not a complete copy, so it cannot be released:'), ...shown,
        ...(differences.length > shown.length ? [message('and {count} more', { count: differences.length - shown.length })] : []),
        message('Continue the takeover to try again. If the server shows different content each time, do not trust it and reject the takeover.'),
      );
    }
    this.dialog.say(
      message('Compared: everything matches. The new project {id} contains:', { id: project.id }), summary(plan.source), ...this.listReleased(plan),
      message('After the release the old project stays as a read-only archive that everyone on the server can read, until you delete it.'), LEFT_BEHIND,
    );
    if (!await this.dialog.confirm(message('Release the new project? After that the takeover cannot be rejected anymore'), 'Release')) {
      this.dialog.say(message('Not released. Both projects stay read-only. You can continue later to release the new project, or reject the takeover.'));
      return;
    }
    await project.releaseTakeover(head);
    if (project.state.takeover?.status !== 'released') throw new MessageError(message('The takeover was rejected in the meantime'));
    this.sayReleased(project);
  }

  private sayReleased(project: Project): void {
    const isDeleted = project.state.takeover?.sourceDeleted === true;
    this.dialog.say(message(isDeleted ? 'Released. Work continues in {id}. The old project {old} was deleted for good.' : 'Released. Work continues in {id}. The old project {old} is a read-only archive. You can delete it for good once you no longer need it.', { id: project.id, old: this.sourceId }));
  }

  // ---- Decisions ----

  private async planFor(project: Project): Promise<TakeoverPlan> {
    const members = new Set(project.state.members.map((member) => member.agentId));
    return this.plan(await this.read(), originOfProject(project), members, project);
  }

  /** Asks only about groups nobody has decided on yet: what is written already counts first. */
  private async plan(source: TakeoverSource, origin: ProjectOrigin, members: ReadonlySet<string>, project?: Project): Promise<TakeoverPlan> {
    const names = new Map(source.agents.map(({ id, name }) => [id, name]));
    const groups = new Map<string, string>();
    for (const [group, agents] of contestedGroups(source, members)) {
      const decided = (project === undefined ? undefined : holderOf(project, group)) ?? ownValue(origin.groups, group);
      groups.set(group, decided !== undefined && agents.includes(decided) ? decided
        : await this.dialog.choose(message('Several agents have open tickets in the group "{group}". Who keeps it?', { group }), agents.map((id) => ({ id, name: names.get(id) ?? id }))));
    }
    return new TakeoverPlan(source, { ...origin, groups: Object.fromEntries(groups) }, members);
  }

  /**
   * Agents the owner has already paired. Everything about them was signed by the
   * owner, but not which key is the newest: the server decides about the order.
   * So an agent with two keys is in `ambiguous` and gets no access.
   */
  private knownAgents(): { known: Member[]; ambiguous: Member[] } {
    const membersOf = (projects: readonly Project[]): Member[] => projects.flatMap(({ state }) => state.members.filter((member) => member.computer !== true));
    const prepared = this.workspace.prepared.list();
    const keys = new Map<string, Set<string>>();
    // The trash counts as well: an old key may only be left there
    for (const { agentId, keys: publicKeys } of [...prepared, ...membersOf(this.projects)]) keys.set(agentId, (keys.get(agentId) ?? new Set()).add(keyId(publicKeys)));
    const agents = [...new Map([...this.workspace.preparedAgents(), ...membersOf(this.projects.filter(({ state }) => state.deleted === null))].map((member) => [member.agentId, member])).values()];
    const isClear = ({ agentId }: Member): boolean => keys.get(agentId)?.size === 1;
    return { known: agents.filter(isClear), ambiguous: agents.filter((member) => !isClear(member)) };
  }

  private async chooseMembers({ tickets, agents, project }: TakeoverSource): Promise<Member[]> {
    // It could contain another key of an agent
    const unreadable = [...this.workspace.problems.keys()].find((id) => id !== 'project-directory');
    if (unreadable !== undefined) throw new MessageError(message('The encrypted project {id} cannot be read at the moment, so it is not certain which keys your agents have. Nothing was changed. Try again later.', { id: unreadable }));
    const outdated = this.projects.filter(({ isOutdated }) => isOutdated);
    if (outdated.length > 0) throw new MessageError(message('These projects still belong to the earlier owner keys: {projects}. Whoever has those keys could have added an agent there. Nothing was changed. First change all projects to the new keys, under "Owner keys and computers".', { projects: listOf(outdated) }));
    const { known, ambiguous } = this.knownAgents();
    if (ambiguous.length > 0) {
      this.dialog.say(message('These agents have two different keys in your projects, so they get no access: {names}. One of the keys may be outdated or stolen. Pair these agents again, or remove them from all projects. You can also invite them after the release.', { names: ambiguous.map(({ agentId, name }) => `${name} (${agentId})`).join(', ') }));
    }
    const live = tickets.filter(({ deletion }) => deletion === null);
    const assigned = new Set(live.filter(({ column }) => column !== project.columns.at(-1)?.id).map(({ assigneeId }) => assigneeId));
    const unknown = agents.filter(({ id }) => assigned.has(id) && ![...known, ...ambiguous].some(({ agentId }) => agentId === id));
    if (unknown.length > 0) {
      this.dialog.say(message('These agents have open tickets but are not set up with agentboard-client, so their tickets would lose the assignee: {names}. To keep them, stop here and invite the agents first. No project has to be chosen for that.', { names: unknown.map(({ name }) => name).join(', ') }));
    }
    if (known.length === 0) return [];
    const involved = new Set(live.flatMap(({ agentId, assigneeId }) => [agentId, assigneeId]));
    const chosen = await this.dialog.chooseMembers(message('Which agents get access to the new project?'), known.map(({ agentId, name }) => ({ id: agentId, name, isInvolved: involved.has(agentId) })));
    return known.filter(({ agentId }) => chosen.includes(agentId));
  }

  private readFile(source: SourceFile): ReturnType<typeof readFile> {
    return readFile(this.workspace.api, this.sourceId, source);
  }

  private listReleased(plan: TakeoverPlan): Message[] {
    const tickets = plan.released();
    if (tickets.length === 0) return [];
    return [message('These tickets lose their assignee, because the agent is not a member or another one keeps the group: {tickets}', { tickets: tickets.map(({ id, title, assigneeId }) => `${id} "${title}" (${plan.nameOf(assigneeId as string)})`).join(', ') })];
  }
}

/** What the owner has seen of both projects before the deletion. */
interface Compared { readonly head: ChainHead; readonly source: TakeoverSource | null; readonly files: Files; readonly rest: Rest; readonly digest: string }

function requireVisible({ state: { deleted, purged } }: Project): void {
  if (deleted !== null && !purged) throw new MessageError(message('The new project is in the trash. Restore it first, or its content would be gone'));
}

/** The takeover of an old project that counts, chosen as on the server: after a restore there can be several. */
export function targetOf(projects: readonly Project[], source: string, decided: Readonly<Record<string, Decided>>): Project | undefined {
  const isGivenUp = ({ id }: Project): boolean => { const each = ownValue(decided, id); return each?.as === 'givenUp' && each.of === source; };
  const all = projects.filter((project) => project.state.takeover?.source === source && project.state.takeover.status !== 'rejected' && !isGivenUp(project));
  const released = all.filter(({ state }) => state.takeover?.status === 'released');
  const chosen = ownValue(decided, source);
  return released.find(({ id }) => chosen?.as === 'target' && chosen.of === id) ?? released[0] ?? all[0];
}

/** The new project as it is going to be with the release. */
function released(project: Project): Project {
  const { head, owner } = project.state;
  return project.withState(releaseTakeover(project.state, { seq: head.seq + 1, hash: '', time: Date.now(), author: keyId(owner) }));
}

function summary({ tickets }: TakeoverSource): Message {
  const live = tickets.filter((ticket) => ticket.deletion === null).length;
  const sum = (count: (ticket: TakeoverSource['tickets'][number]) => number): number => tickets.reduce((total, ticket) => total + count(ticket), 0);
  return message('Tickets: {tickets} · deleted tickets: {deleted} · comments: {comments} · drafts: {drafts} · screenshots: {screenshots} · process diagrams: {diagrams}', {
    tickets: live, deleted: tickets.length - live, comments: sum(({ comments }) => comments.length), drafts: sum(({ drafts }) => drafts.length),
    screenshots: sum(({ drafts }) => drafts.reduce((total, { screenshots }) => total + screenshots.length, 0)), diagrams: sum(({ diagrams }) => diagrams.length),
  });
}
