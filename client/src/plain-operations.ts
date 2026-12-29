import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { v7 } from 'uuid';
import { hasEnded, lockContent, type Store } from './store.js';

/** What a tool asks for. */
export interface Operation { readonly op: string; readonly args: Readonly<Record<string, unknown>> }

/** A write whose answer has not arrived yet. Holds no content, only a hash to recognise a repetition. */
interface Pending {
  readonly key: string;
  readonly operationId: string;
  /** Id of the new project, ticket or comment. */
  readonly objectId?: string;
  /** Id of the data on the server when it began. A restored server refuses it. */
  readonly dataSet?: string;
  /** The call that waits for the answer, with its program. `null`: nobody any more, it was lost. */
  readonly by: string | null;
}

export interface Ids extends Pick<Pending, 'operationId' | 'objectId' | 'dataSet'> {
  /** The call these ids belong to. Once the same call has them again, the earlier one cannot end it. */
  readonly by: string;
  /** From an earlier call whose answer was lost. */
  readonly isReused: boolean;
}

/** One call of a tool, from the request of the agent to the answer. */
interface Call {
  readonly since: number;
  /** `by` of everything begun in it. */
  readonly begun: Set<string>;
  readonly answered: Owned[];
  /** The agent no longer waits. Whatever still arrives, it does not learn about it. */
  isGone: boolean;
}
type Owned = Pick<Ids, 'operationId' | 'by'>;
const calls = new AsyncLocalStorage<Call>();
/** This program, in the same way as in a lock. */
const PROGRAM = lockContent();
/** `by` of what somebody in this program still waits for. */
const awaited = new Set<string>();

const PATIENCE = 20_000;
/** Many agents give up after 60 seconds. So the whole call of an agent has one time for further attempts, whatever took it. */
export function hasTimeLeft(): boolean {
  const call = calls.getStore();
  return call === undefined || (!call.isGone && Date.now() - call.since < PATIENCE);
}
const MOST_ATTEMPTS = 3;
/** Waits before the next attempt after a lost connection. `false`: there should be none. */
export async function isWorthAnotherAttempt(attempt: number): Promise<boolean> {
  if (attempt >= MOST_ATTEMPTS || !hasTimeLeft()) return false;
  await new Promise((resolve) => setTimeout(resolve, 300 * attempt));
  return hasTimeLeft();
}

const FILE = 'plain-operations.json';
const CREATES: readonly string[] = ['create_project', 'create_ticket', 'add_comment'];
/** These add something each time. Doing one twice leaves a duplicate for good. */
const ADDS: readonly string[] = [...CREATES, 'save_html_draft', 'add_draft_screenshot', 'save_process_diagram'];
/**
 * How long a call that only sets a state counts as the lost one. An agent repeats at
 * once. Later, "move to done" is meant as it is, and doing it twice does no harm.
 * What adds something has no limit: after a long pause it would be there twice.
 */
export const SAME_CALL_LIFETIME = 10 * 60 * 1000;
const isTooOld = (operationId: string): boolean => parseInt(operationId.replace('-', '').slice(0, 12), 16) < Date.now() - SAME_CALL_LIFETIME;
export const isWrite = (op: string): boolean => !op.startsWith('get_') && !op.startsWith('list_');

const keyOf = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/**
 * For both kinds of projects. Remembers each write until its answer has arrived. If the answer was lost, the same
 * call gets the same ids again, also after a restart, and the server executes it once.
 */
export class PlainOperations {
  constructor(private readonly store: Store) {}

  /**
   * Answers a call of the agent. Only at its end the writes in it count as answered. If the agent
   * gives up before (`signal`), the same call gets the same ids again, even while this one still runs.
   */
  async during<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    const call: Call = { since: Date.now(), begun: new Set(), answered: [], isGone: signal.aborted };
    let noted: Promise<void> | undefined;
    const end = (): void => { for (const by of call.begun) awaited.delete(by); };
    const leave = (): void => {
      call.isGone = true;
      end();
      // Other programs only see that this one still runs. If it cannot be written down, the same call here is still recognised
      noted = this.free([...call.begun]).catch(() => undefined);
    };
    signal.addEventListener('abort', leave, { once: true });
    try {
      return await calls.run(call, work);
    } finally {
      try {
        if (call.answered.length > 0) await this.change((pending) => { if (!call.isGone) this.forget(pending, call.answered); });
      } finally {
        signal.removeEventListener('abort', leave);
        end();
        await noted;
      }
    }
  }

  /** Ids for each write, `undefined` for a read. */
  begin(operations: readonly Operation[], dataSet: string): Promise<(Ids | undefined)[]> {
    return this.change((pending) => operations.map((operation) => {
      if (!isWrite(operation.op)) return undefined;
      return this.take(pending, keyOf([operation.op, operation.args]), ADDS.includes(operation.op), { dataSet, ...(CREATES.includes(operation.op) ? { objectId: randomUUID() } : {}) });
    }));
  }

  /** One id for all changes of an encrypted project, because they become one entry. */
  beginTogether(projectId: string, writes: readonly Operation[]): Promise<Ids> {
    return this.change((pending) => this.take(pending, keyOf(['encrypted', projectId, ...writes.map(({ op, args }) => [op, args])]), writes.some(({ op }) => ADDS.includes(op)), {}));
  }

  private take(pending: Pending[], key: string, isAdding: boolean, created: Pick<Pending, 'objectId' | 'dataSet'>): Ids {
    this.requireAgent();
    const index = pending.findIndex((other) => other.key === key && (other.by === null || (other.by.startsWith(PROGRAM) ? !awaited.has(other.by) : hasEnded(other.by))));
    const [lost] = index < 0 ? [] : pending.splice(index, 1);
    const isReused = lost !== undefined && (isAdding || !isTooOld(lost.operationId));
    const { operationId, objectId, dataSet }: Omit<Pending, 'key' | 'by'> = isReused ? lost : { operationId: v7(), ...created };
    const ids = { operationId, ...(objectId === undefined ? {} : { objectId }), ...(dataSet === undefined ? {} : { dataSet }) };
    const by = `${PROGRAM} ${randomUUID()}`;
    pending.push({ ...ids, key, by });
    awaited.add(by);
    calls.getStore()?.begun.add(by);
    return { ...ids, by, isReused };
  }

  /** A call that nobody waits for must not begin anything: the same call may be running again. */
  private requireAgent(): void {
    if (calls.getStore()?.isGone === true) throw new Error('This call was cancelled');
  }

  /** The answer has arrived. */
  async finish(answered: readonly Owned[]): Promise<void> {
    const call = calls.getStore();
    if (call === undefined) await this.change((pending) => { this.forget(pending, answered); });
    else call.answered.push(...answered);
  }

  private forget(pending: Pending[], answered: readonly Owned[]): void {
    const kept = pending.filter(({ by }) => !answered.some((ids) => ids.by === by));
    pending.splice(0, pending.length, ...kept);
    for (const { by } of answered) awaited.delete(by);
  }

  /** The answer was lost. The next same call goes on with these ids. */
  async release(lost: readonly Owned[]): Promise<void> {
    const owners = lost.map(({ by }) => by);
    await this.free(owners);
    for (const by of owners) awaited.delete(by);
  }

  /** Whatever the same call has taken again meanwhile stays with that one. */
  private async free(owners: readonly string[]): Promise<void> {
    if (owners.length === 0) return;
    await this.change((pending) => {
      pending.splice(0, pending.length, ...pending.map((each) => (each.by !== null && owners.includes(each.by) ? { ...each, by: null } : each)));
    });
  }

  /** It never arrived and is too old now. The object keeps its id. */
  renew(ids: Ids): Promise<Ids> {
    const operationId = v7();
    return this.change((pending) => {
      this.requireAgent();
      pending.splice(0, pending.length, ...pending.map((each) => (each.by === ids.by ? { ...each, operationId } : each)));
      return { ...ids, operationId };
    });
  }

  private change<T>(work: (pending: Pending[]) => T): Promise<T> {
    return this.store.exclusively(FILE, () => {
      const pending = (this.store.read(FILE) as Pending[] | undefined) ?? [];
      const result = work(pending);
      this.store.write(FILE, pending);
      return Promise.resolve(result);
    });
  }
}
