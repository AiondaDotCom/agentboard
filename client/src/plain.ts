import type { BatchOperationResult, Project as PlainProject } from '../../src/types.js';
import { ServerError } from './connection.js';
import { isWorthAnotherAttempt, isWrite, PlainOperations, type Ids, type Operation } from './plain-operations.js';
import { TamperError, type Workspace } from './project.js';
import { REPEATED, SAME_CALL, saidByServer, told } from './repeated.js';

/** One result of a batch, as on the server. */
export interface Outcome { op: string; ok: boolean; result?: unknown; error?: string; repeated?: true; note?: string }

type Wire = Operation & { readonly ids?: Ids | undefined };

/** The name an agent gives a project that exists. */
const newName = ({ op, args }: Operation): { id: string; name: string }[] => (op === 'update_project' && typeof args['name'] === 'string' ? [{ id: String(args['project_id']), name: args['name'].trim() }] : []);
const failed = (op: string, error: string): Outcome => ({ op, ok: false, error });
const targetsOf = ({ op, args }: Operation): string[] => [args['project_id'], ...(op === 'move_ticket_to_project' ? [args['target_project_id']] : [])].map(String);
/** These show a project, and its name counts for the project that was asked about. */
const SHOW_PROJECT: readonly string[] = ['get_project', 'create_project', 'update_project'];
function checkProject({ op, args, ids }: Wire, outcome: Outcome): Outcome {
  if (!outcome.ok || !SHOW_PROJECT.includes(op)) return outcome;
  const wanted = op === 'create_project' ? ids?.objectId : args['project_id'];
  return (outcome.result as PlainProject | undefined)?.id === wanted ? outcome : failed(op, 'Do not trust this server right now: it answered with another project. Whether something was changed is not known');
}
const wait = (milliseconds: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, milliseconds));

/**
 * Projects the server can read, through the same encrypted connection and with the
 * same signed-in agent. Before anything is written there, `Directory` has to agree.
 */
export class PlainProjects {
  private readonly operations: PlainOperations;
  private readonly seen = new Set<string>();
  /** Not known as encrypted after a look into the list the owner signed. */
  private readonly checked = new Set<string>();
  /** Asked before the first change, see `plain-operations.ts`. */
  private dataSet: string | undefined;

  constructor(private readonly workspace: Workspace) {
    this.operations = new PlainOperations(workspace.store);
  }

  /** What the server lists as readable. It could be a lie, so nothing may be written because of it. */
  async list(): Promise<PlainProject[]> {
    const [answer] = await this.send([{ op: 'list_projects', args: {} }]);
    const projects = (answer as BatchOperationResult).result as PlainProject[];
    for (const { id } of projects) this.seen.add(id);
    await this.workspace.directory.seen(projects);
    return projects;
  }

  /** Whether calls for this project go here. A project known as encrypted never does. */
  async has(id: string): Promise<boolean> {
    const { directory } = this.workspace;
    if (directory.isEncrypted(id)) return false;
    if (!directory.isPlain(id) && !this.checked.has(id)) {
      // Only the server says so, and this computer may not have the list yet that says otherwise
      await directory.load();
      if (directory.isEncrypted(id)) {
        if ((await this.list()).some((project) => project.id === id)) throw new Error(directory.reason(id));
        return false;
      }
      this.checked.add(id);
    }
    return directory.isPlain(id) || this.seen.has(id) || (await this.list()).some((project) => project.id === id);
  }

  /** In order. A failure does not stop the others, as on the server. */
  async run(operations: readonly Operation[]): Promise<Outcome[]> {
    const refusals = await this.refusals(operations);
    const accepted = operations.filter((_, index) => refusals[index] === undefined);
    const outcomes = accepted.length === 0 ? [] : await this.execute(accepted);
    return operations.map(({ op }, index) => {
      const refusal = refusals[index];
      return refusal === undefined ? outcomes.shift() as Outcome : failed(op, refusal);
    });
  }

  private reason(operation: Operation): string | undefined {
    const { directory } = this.workspace;
    const [source, target] = targetsOf(operation);
    if (target !== undefined && directory.isEncrypted(target)) return 'A ticket cannot be moved into an encrypted project. Create it there';
    return [source, target].map((id) => (id === undefined ? undefined : directory.reason(id))).find((reason) => reason !== undefined);
  }

  private async refusals(operations: readonly Operation[]): Promise<(string | undefined)[]> {
    let problem: string | undefined;
    if (operations.some(({ op }) => isWrite(op))) {
      try {
        await this.workspace.directory.load();
      } catch (error) {
        if (!(error instanceof TamperError)) throw error;
        problem = `${error.message}. Nothing was written to projects without encryption`;
      }
    }
    return operations.map((operation) => (isWrite(operation.op) ? problem ?? (operation.op === 'create_project' ? undefined : this.reason(operation)) : undefined));
  }

  private async execute(operations: readonly Operation[]): Promise<Outcome[]> {
    const isWriting = operations.some(({ op }) => isWrite(op));
    if (isWriting) this.dataSet ??= (await this.workspace.api.call<{ set: string }>('GET', '/restore')).set;
    const begun = await this.operations.begin(operations, this.dataSet ?? '');
    const wires: Wire[] = operations.map((operation, index) => ({ ...operation, ids: begun[index] }));
    const ids = begun.filter((each) => each !== undefined);
    try {
      for (const { op, args, ids: own } of wires) if (op === 'create_project') await this.workspace.directory.created(own?.objectId as string, String(args['name']).trim());
      for (const { id, name } of wires.flatMap(newName)) await this.workspace.directory.choose({ id, name });
      const answers = await this.send(wires);
      const outcomes: Outcome[] = [];
      for (const [index, answer] of answers.entries()) {
        const wire = wires[index] as Wire;
        const outcome = checkProject(wire, await this.settle(wire, answer));
        await this.learnName(wire, outcome);
        outcomes.push(outcome);
      }
      await this.operations.finish(ids);
      return outcomes;
    } catch (error) {
      // A repeat that is refused says nothing about the first attempt
      if (error instanceof ServerError) for (const chosen of wires.filter(({ ids: own }) => own?.isReused !== true).flatMap(newName)) await this.workspace.directory.discard(chosen);
      await this.operations.release(ids);
      if (error instanceof ServerError || ids.length === 0) throw error;
      throw new Error(`The answer of the server was lost, and the change may have been saved or not: ${told(error)}. Read the project first. ${SAME_CALL}`, { cause: error });
    }
  }

  /** Its own new name is no surprise. Any other one is. */
  private async learnName(wire: Wire, { ok, result }: Outcome): Promise<void> {
    const { op } = wire;
    const { directory } = this.workspace;
    const [chosen] = newName(wire);
    if (!ok && chosen !== undefined && wire.ids?.isReused !== true) await directory.discard(chosen);
    if (!ok || !SHOW_PROJECT.includes(op)) return;
    const { id, name } = result as PlainProject;
    await (chosen?.name === name ? directory.renamed({ id, name }) : directory.seen([{ id, name }]));
  }

  /** After seven days the server no longer knows whether a write had arrived. The id of the object tells. */
  private async settle(wire: Wire, { op, ok, result, error, repeated, code, object }: BatchOperationResult, isRenewed = false): Promise<Outcome> {
    const again = { repeated: true, note: REPEATED } as const;
    if (code === 'data_set_changed') {
      this.dataSet = undefined;
      return failed(op, 'The server was restored from a backup after this call began. It was not executed now, and what was done before may be gone. Read the current state first. If the change is still needed, make the call again');
    }
    // Repeated by this very call after a broken connection, it was carried out now
    if (code !== 'operation_expired') return { op, ok, ...(ok ? { result } : { error: saidByServer(error as string) }), ...(repeated === true && wire.ids?.isReused === true ? again : {}) };
    if (object === 'deleted' || object === 'purged') return failed(op, 'This call was already executed more than seven days ago, and what it created has been deleted since. It was not created again');
    if (object === 'live') return { op, ok: true, ...again, result: await this.read(wire) };
    if (wire.ids?.objectId === undefined) return failed(op, 'The same call got no answer more than seven days ago, and nobody can tell any more whether it was carried out. Nothing was done now. Look at the project, and make the call again if it is missing there');
    if (isRenewed) return failed(op, 'The server takes this new call for more than seven days old. Check the clock of this computer');
    const [renewed] = await this.send([{ ...wire, ids: await this.operations.renew(wire.ids) }]);
    return this.settle(wire, renewed as BatchOperationResult, true);
  }

  private async read({ op, args, ids }: Wire): Promise<unknown> {
    const id = ids?.objectId;
    const ticket = { project_id: args['project_id'], ticket_id: args['ticket_id'] ?? id };
    const [answer] = await this.send([{ create_project: { op: 'get_project', args: { project_id: id } }, create_ticket: { op: 'get_ticket', args: ticket } }[op] ?? { op: 'get_comments', args: ticket }]);
    const result = answer?.result;
    return Array.isArray(result) ? (result as { id: string }[]).find((comment) => comment.id === id) : result;
  }

  /** Repeats after a lost connection. The ids make sure that everything is executed once. */
  private async send(wires: readonly Wire[]): Promise<BatchOperationResult[]> {
    const operations = wires.map(({ op, args, ids }) => ({ op, args, ...(ids === undefined ? {} : { operation_id: ids.operationId, object_id: ids.objectId, data_set: ids.dataSet }) }));
    const since = Date.now();
    for (let attempt = 1; ; attempt++) {
      try {
        const { results } = await this.workspace.api.request<{ results: BatchOperationResult[] }>('POST', '/api/batch', { operations });
        if (results.length !== wires.length) throw new Error('The server answered something else');
        return results;
      } catch (error) {
        // A refusal says nothing about an earlier attempt without an answer
        if (error instanceof ServerError && attempt > 1) throw new Error(told(error), { cause: error });
        if (error instanceof ServerError || !isWorthAnotherAttempt(attempt, since)) throw error;
        await wait(300 * attempt);
      }
    }
  }
}
