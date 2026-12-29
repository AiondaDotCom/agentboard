import type { Project as PlainProject } from '../../src/types.js';
import { isOdd, plainName, requireAllReadable } from './former-plain.js';
import { message } from './message.js';
import { ownValue } from './own-value.js';
import { PlainProjects } from './plain.js';
import type { Workspace } from './project.js';
import type { Dialog } from './take-over.js';
import { projectView } from './view.js';

/**
 * A person decides which projects may be written to without encryption. The owner
 * decides for all agents and signs it, on the computer of an agent it is for that agent alone.
 */
export class AllowPlain {
  constructor(private readonly workspace: Workspace, private readonly dialog: Dialog) {}

  /** Without an id, asks for each project that is not decided yet. */
  async run(id?: string): Promise<void> {
    const { directory } = this.workspace;
    // First everything that is encrypted, so that none of it can be offered here
    const secret = (await this.workspace.refresh()).map((project) => plainName(projectView(project).name));
    await directory.load();
    if (id !== undefined && directory.isEncrypted(id)) throw new Error(`Project ${id} is encrypted. It never becomes readable again`);
    if (id !== undefined && directory.isDeleted(id)) throw new Error(`Project ${id} was taken over into an encrypted one and deleted for good. Nothing may be written under this id any more`);
    requireAllReadable(this.workspace);
    const listed = await this.projects();
    const chosen = id === undefined ? listed.filter((project) => project.takenOver === undefined && !directory.isEncrypted(project.id) && !directory.isDeleted(project.id) && !directory.isAgreed(project)) : listed.filter((project) => project.id === id);
    if (chosen.length === 0) throw new Error(id === undefined ? 'There is no project left to decide about' : `The server knows no project ${id} without encryption`);
    for (const project of chosen) {
      this.dialog.say(message('Project "{name}"', { name: project.name }), message('{id}', { id: project.id }), message('The server and every agent on it can read everything written there.'));
      const before = directory.isPlain(project.id) ? directory.namesOf(project.id).filter((name) => name !== project.name) : [];
      if (before.length > 0) this.dialog.say(message('It was allowed under another name: {names}. Say yes only if it was renamed on purpose.', { names: before.map((name) => `"${name}"`).join(', ') }));
      const former = ownValue(directory.formerPlain(), project.id);
      if (former !== undefined) this.dialog.say(message('It was allowed with the earlier owner keys, under these names: {names}. Whoever has those keys could have added it.', { names: former.map((name) => `"${name}"`).join(', ') || '-' }));
      if (secret.includes(plainName(project.name))) this.dialog.say(message('CAREFUL: You also have an encrypted project with this name. Someone could have made this one to get at its content.'));
      if (this.workspace.vanished.size > 0) this.dialog.say(message('CAREFUL: The server no longer lists encrypted projects that this computer knows: {ids}. Make sure that this one does not only take the name of one of them.', { ids: [...this.workspace.vanished].join(', ') }));
      if (isOdd(project.name)) this.dialog.say(message('CAREFUL: The name contains invisible characters. It may only look like the name of another project.'));
      const question = this.isOwner ? message('May all agents write there?') : message('May the agent "{name}" write there?', { name: this.workspace.identity.name });
      if (!await this.dialog.confirm(question, 'Allow')) { if (former !== undefined) await directory.settled([project.id]); this.dialog.say(message('Not allowed.')); continue; }
      await (this.isOwner ? directory.sign({ [project.id]: 'plain' }, { [project.id]: project.name }) : directory.allow(project));
      if (former !== undefined) await directory.settled([project.id]);
      this.dialog.say(message('Allowed.'));
    }
  }

  /** Takes back what was allowed. What is there already stays readable. */
  async revoke(id: string): Promise<void> {
    if (this.workspace.directory.isEncrypted(id)) throw new Error(`Project ${id} is encrypted. There is nothing to take back`);
    await (this.isOwner ? this.workspace.directory.sign({ [id]: null }) : this.workspace.directory.revoke(id));
    this.dialog.say(message(this.isOwner
      ? 'Project {id} is no longer in the list for all agents. An agent that created it, or for which it was allowed on its own computer, can still write there.'
      : 'This agent no longer writes to project {id}, unless the owner allows it for all agents.', { id }));
  }

  private get isOwner(): boolean { return this.workspace.identity.role === 'owner'; }

  private projects(): Promise<PlainProject[]> {
    return this.isOwner ? this.workspace.api.request<PlainProject[]>('GET', '/api/projects') : new PlainProjects(this.workspace).list();
  }
}
