import type { TakeoverSource } from '../../src/e2e/takeover-source.js';
import type { EarlierChange } from './take-over-plan.js';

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

  constructor({ agents, project }: TakeoverSource) {
    this.agents = new Renames(new Set(agents.map(({ name }) => name)));
    this.columns = new Renames(new Set(project.columns.map(({ title }) => title)));
  }

  /** Origins and parts of them. Every `author` is a name. */
  isSameOrigin(then: unknown, now: unknown): boolean {
    const [before, after] = [then, now].map((origin) => {
      const authors: (string | null)[] = [];
      const rest = JSON.stringify(origin, (key, value: unknown) => {
        if (key !== 'author') return value;
        authors.push(value as string | null);
        return undefined;
      });
      return { authors, rest };
    }) as [{ authors: (string | null)[]; rest: string }, { authors: (string | null)[]; rest: string }];
    return before.rest === after.rest && before.authors.length === after.authors.length && before.authors.every((author, index) => this.agents.isSame(author, after.authors[index] ?? null));
  }

  /** Whether the old history begins with everything that was taken over. */
  isContinued(then: readonly EarlierChange[], now: readonly EarlierChange[]): boolean {
    return then.every((change, index) => { const other = now[index]; return other !== undefined && this.isSameChange(change, other); });
  }

  private isSameChange(then: EarlierChange, now: EarlierChange): boolean {
    const names = then.field === 'column' ? this.columns : then.field === 'assigneeId' || then.field === 'agentId' ? this.agents : undefined;
    const isSame = (before: string, after: string): boolean => (names === undefined || before === '' || after === '' ? before === after : names.isSame(before, after));
    return then.time === now.time && then.field === now.field && this.agents.isSame(then.author, now.author) && isSame(then.before, now.before) && isSame(then.after, now.after);
  }
}
