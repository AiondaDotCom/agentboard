import type { EarlierChange, Reference, TakeoverPlan, TicketOrigin } from './take-over-plan.js';

/** Names of agents or columns that stand for ids: one can be renamed without a change of what mentions it. */
class Renames {
  private readonly renamed = new Map<string, string>();

  constructor(private readonly current: ReadonlySet<string>) {}

  isSame(then: string | null, now: string | null): boolean {
    if (then === now) return true;
    // If the former name still exists, this is about something else
    if (then === null || now === null || this.current.has(then)) return false;
    // And it had only one
    const known = this.renamed.get(now) ?? then;
    this.renamed.set(now, known);
    return known === then;
  }
}

/** Compares what was taken over with the old project of today. */
export class FormerNames {
  private readonly agents: Renames;
  private readonly columns: Renames;

  constructor(private readonly plan: TakeoverPlan) {
    const { agents, project } = plan.source;
    this.agents = new Renames(new Set(agents.map(({ name }) => name)));
    this.columns = new Renames(new Set(project.columns.map(({ title }) => title)));
  }

  /** Origins and parts of them. Every `author` is a name. */
  isSameOrigin(then: unknown, now: unknown): boolean {
    const [before, after] = [then, now].map((origin) => {
      const authors: (string | null)[] = [];
      const rest = JSON.stringify(origin, (key, value: unknown) => {
        // Steps of a process diagram can be called anything, also like this
        if (key === 'nodes') return Object.entries(value as object);
        if (key !== 'author') return value;
        authors.push(value as string | null);
        return undefined;
      });
      return { authors, rest };
    }) as [{ authors: (string | null)[]; rest: string }, { authors: (string | null)[]; rest: string }];
    return before.rest === after.rest && before.authors.length === after.authors.length && before.authors.every((author, index) => this.agents.isSame(author, after.authors[index] ?? null));
  }

  /** Who created a ticket, and when. Who it was assigned to and how it was deleted are compared on their own. */
  isSameStart(then: TicketOrigin | null, now: TicketOrigin | null): boolean {
    const start = (origin: TicketOrigin | null): unknown => (origin === null ? null : { author: origin.author, createdAt: origin.createdAt });
    return this.isSameOrigin(start(then), start(now));
  }

  isSameDeletion(then: TicketOrigin['deletion'], now: TicketOrigin['deletion']): boolean {
    // A ticket that is gone since is named with its original id. It is still the same one
    const tickets = (references: readonly Reference[]): string[] => references.map((each) => ('id' in each ? each.id : this.plan.newId('ticket', each.ticket))).sort();
    const comparable = (deletion: TicketOrigin['deletion']): unknown => (deletion === null ? null : { ...deletion, dependsOn: tickets(deletion.dependsOn), neededBy: tickets(deletion.neededBy) });
    return this.isSameOrigin(comparable(then), comparable(now));
  }

  /** Whether the old history begins with everything that was taken over. */
  isContinued(then: readonly EarlierChange[], now: readonly EarlierChange[]): boolean {
    return then.every((change, index) => { const other = now[index]; return other !== undefined && this.isSameChange(change, other); });
  }

  /** Two values in a history. */
  isSameValue(field: string, then: string, now: string): boolean {
    const names = field === 'column' ? this.columns : field === 'assigneeId' || field === 'agentId' ? this.agents : undefined;
    const isSameTicket = (before: string, after: string | undefined): boolean => before === after || this.plan.newId('ticket', before) === after || (after !== undefined && before === this.plan.newId('ticket', after));
    const isSameList = (before: readonly string[], after: readonly string[]): boolean => before.length === after.length && before.every((id, index) => isSameTicket(id, after[index]));
    if (field === 'depends_on') return isSameList(then.split(', '), now.split(', '));
    return names === undefined || then === '' || now === '' ? then === now : names.isSame(then, now);
  }

  private isSameChange(then: EarlierChange, now: EarlierChange): boolean {
    return then.time === now.time && then.field === now.field && this.agents.isSame(then.author, now.author) && this.isSameValue(then.field, then.before, now.before) && this.isSameValue(then.field, then.after, now.after);
  }
}
