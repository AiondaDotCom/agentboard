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
  /** Who is waiting for the answer. `null`: nobody any more, it was lost. */
  readonly by: string | null;
}

export interface Ids extends Pick<Pending, 'operationId' | 'objectId' | 'dataSet'> {
  /** From an earlier call whose answer was lost. */
  readonly isReused: boolean;
}

/** One call of a tool, from the request of the agent to the answer. */
interface Call {
  readonly begun: Set<string>;
  readonly answered: Pick<Ids, 'operationId'>[];
  /** The agent no longer waits. Whatever still arrives, it does not learn about it. */
  isGone: boolean;
}
const calls = new AsyncLocalStorage<Call>();
/** What somebody in this program still waits for. */
const awaited = new Set<string>();

const PATIENCE = 20_000;
/** Many agents give up after 60 seconds. After one long attempt it is better to say that the answer is missing. */
export const isWorthAnotherAttempt = (attempt: number, since: number): boolean => attempt < 3 && (calls.getStore() === undefined || Date.now() - since < PATIENCE);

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
  /** This program, in the same way as in a lock. */
  private readonly me = lockContent();

  constructor(private readonly store: Store) {}

  /**
   * Answers a call of the agent. Only at its end the writes in it count as answered. If the agent
   * gives up before (`signal`), the same call gets the same ids again, even while this one still runs.
   */
  async during<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    const call: Call = { begun: new Set(), answered: [], isGone: signal.aborted };
    const leave = (): void => {
      call.isGone = true;
      for (const id of call.begun) awaited.delete(id);
    };
    signal.addEventListener('abort', leave, { once: true });
    try {
      return await calls.run(call, work);
    } finally {
      try {
        if (call.answered.length > 0) await this.change((pending) => { if (!call.isGone) this.forget(pending, call.answered); });
      } finally {
        signal.removeEventListener('abort', leave);
        if (!call.isGone) leave();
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
    const index = pending.findIndex((other) => other.key === key && (other.by === null || (other.by === this.me ? !awaited.has(other.operationId) : hasEnded(other.by))));
    const [lost] = index < 0 ? [] : pending.splice(index, 1);
    const isReused = lost !== undefined && (isAdding || !isTooOld(lost.operationId));
    const { operationId, objectId, dataSet }: Omit<Pending, 'key' | 'by'> = isReused ? lost : { operationId: v7(), ...created };
    const ids = { operationId, ...(objectId === undefined ? {} : { objectId }), ...(dataSet === undefined ? {} : { dataSet }) };
    pending.push({ ...ids, key, by: this.me });
    this.await(operationId);
    return { ...ids, isReused };
  }

  /** A call that nobody waits for must not begin anything: the same call may be running again. */
  private requireAgent(): void {
    if (calls.getStore()?.isGone === true) throw new Error('This call was cancelled');
  }

  private await(operationId: string): void {
    awaited.add(operationId);
    calls.getStore()?.begun.add(operationId);
  }

  /** The answer has arrived. */
  async finish(answered: readonly Pick<Ids, 'operationId'>[]): Promise<void> {
    const call = calls.getStore();
    if (call === undefined) await this.change((pending) => { this.forget(pending, answered); });
    else call.answered.push(...answered);
  }

  private forget(pending: Pending[], answered: readonly Pick<Ids, 'operationId'>[]): void {
    const kept = pending.filter(({ operationId }) => !answered.some((ids) => ids.operationId === operationId));
    pending.splice(0, pending.length, ...kept);
    for (const { operationId } of answered) awaited.delete(operationId);
  }

  /** The answer was lost. The next same call goes on with these ids. */
  release(lost: readonly Pick<Ids, 'operationId'>[]): Promise<void> {
    return this.change((pending) => {
      // Already free since the agent gave up, and maybe taken again
      if (calls.getStore()?.isGone === true) return;
      pending.splice(0, pending.length, ...pending.map((each) => (lost.some(({ operationId }) => operationId === each.operationId) ? { ...each, by: null } : each)));
      for (const { operationId } of lost) awaited.delete(operationId);
    });
  }

  /** It never arrived and is too old now. The object keeps its id. */
  renew(ids: Ids): Promise<Ids> {
    const operationId = v7();
    return this.change((pending) => {
      this.requireAgent();
      pending.splice(0, pending.length, ...pending.map((each) => (each.operationId === ids.operationId ? { ...each, operationId } : each)));
      this.await(operationId);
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
