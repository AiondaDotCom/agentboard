import { withoutShownInstruction } from '../../src/columns.js';
import { CONFLICT, withSavedVersions } from './expected.js';
import type { Tool } from './mcp.js';
import { isWrite, type Ids, type Operation, type PlainOperations } from './plain-operations.js';
import { plainOperation, plainResult } from './plain-tools.js';
import type { Outcome, PlainProjects } from './plain.js';
import type { Project, Workspace } from './project.js';
import { presentStates, SAME_CALL, told, UncertainError } from './repeated.js';

export interface Parts {
  readonly workspace: Workspace;
  /** Every tool, for both kinds of projects. */
  readonly tools: Readonly<Record<string, Tool>>;
  readonly plain: PlainProjects | undefined;
  /** The tools of one encrypted project whose changes are only collected. */
  /** Remembers calls whose answer was lost. */
  readonly calls: PlainOperations;
  readonly staged: (project: Project) => Readonly<Record<string, Tool>>;
}
type Step = Operation & { readonly index: number };

/** These show more than one project, so they come last and see all changes. */
const OVERVIEWS: readonly string[] = ['list_projects', 'list_agents', 'whoami'];

async function attempt({ op, args }: Operation, tools: Readonly<Record<string, Tool>>): Promise<Outcome> {
  try {
    return { op, ok: true, result: await (tools[op] as Tool).run(args) };
  } catch (error) {
    return { op, ok: false, error: told(error) };
  }
}

/** In a batch, the mark of a call that was carried out before stands beside the result. */
function liftMark(outcome: Outcome): Outcome {
  const { repeated, note, result } = (outcome.result ?? {}) as Partial<Outcome>;
  return outcome.op === 'create_project' && repeated === true ? { ...outcome, repeated, note: String(note), result } : outcome;
}

/** The same call can come with its arguments in another order. */
function inSchemaOrder({ op, args }: Operation, tools: Parts['tools']): Operation {
  try {
    return { op, args: (tools[op] as Tool).check(args) };
  } catch {
    return { op, args };
  }
}

/** One signed entry for all changes. A read that fails concerns nobody else. */
export async function runEncrypted(projectId: string, steps: readonly Step[], { workspace, tools, staged, calls }: Parts): Promise<Outcome[]> {
  const one = async (step: Step): Promise<Outcome> => attempt(step, tools);
  const inOrder = async (each: (step: Step) => Promise<Outcome>): Promise<Outcome[]> => {
    const outcomes: Outcome[] = [];
    for (const step of steps) outcomes.push(await each(step));
    return outcomes;
  };
  const writes = steps.filter(({ op }) => isWrite(op)).map((step) => inSchemaOrder(step, tools));
  if (writes.length === 0) return inOrder(one);
  let ids: Ids | undefined;
  let outcomes: Outcome[] = [];
  /** How many changes there were after each step. */
  const done: number[] = [];
  let broken: Step | undefined;
  /** A version conflict does not stop the rest, so that the agent learns about all of them at once. */
  const reasons = new Map<Step, string>();
  try {
    const target = await workspace.open(projectId);
    ids = await calls.beginTogether(projectId, writes);
    const earlier = await target.together(async (project) => {
      const collected = staged(project);
      outcomes = [];
      done.length = 0;
      broken = undefined;
      reasons.clear();
      for (const step of steps) {
        const outcome = await attempt(step, collected);
        outcomes.push(outcome);
        done.push(project.prepared);
        if (outcome.ok || !isWrite(step.op)) continue;
        const isConflict = outcome.error?.startsWith(CONFLICT) === true;
        if (isConflict || broken === undefined) reasons.set(step, String(outcome.error));
        broken ??= step;
        if (!isConflict) break;
      }
      if (broken !== undefined) throw new Error(reasons.get(broken));
    }, ids.operationId);
    await calls.finish([ids]);
    const { operationId } = ids;
    const saved = target.entries.find((entry) => entry.operationId === operationId);
    if (earlier === undefined) return saved === undefined ? outcomes : outcomes.map((outcome, index) => withSavedVersions(outcome, saved, target.changesAt(saved.seq), done[index] as number));
    const present = await presentStates(target, earlier, writes, tools);
    return await inOrder((step) => (isWrite(step.op) ? Promise.resolve(present.shift() as Outcome) : one(step)));
  } catch (error) {
    const isUncertain = error instanceof UncertainError;
    if (ids !== undefined) await (isUncertain || ids.isReused ? calls.release([ids]) : calls.finish([ids]));
    let message = told(error);
    if (isUncertain) message = `${message}. ${SAME_CALL}`;
    else if (ids?.isReused === true) message = `${message}. Nothing was saved by this call. Whether the same call before was saved is still not known, so read the project first`;
    const why = broken === undefined ? message : `Not saved: operation #${String(broken.index)} (${broken.op}) failed, and the changes of an encrypted project are saved together or not at all`;
    // What was read after a change showed something that never happened
    return inOrder((step) => (isWrite(step.op) ? Promise.resolve({ op: step.op, ok: false, error: reasons.get(step) ?? why }) : one(step)));
  }
}

/** Projects without encryption: one request, every operation for itself. */
async function runPlain(steps: readonly Step[], plain: PlainProjects, tools: Readonly<Record<string, Tool>>): Promise<Outcome[]> {
  const outcomes = new Map<Step, Outcome>();
  const valid = steps.flatMap((step): [Step, Operation][] => {
    try {
      return [[step, plainOperation(step.op, tools[step.op] as Tool, step.args)]];
    } catch (error) {
      outcomes.set(step, { op: step.op, ok: false, error: (error as Error).message });
      return [];
    }
  });
  try {
    const results = valid.length === 0 ? [] : await plain.run(valid.map(([, operation]) => operation));
    results.forEach((outcome, index) => outcomes.set((valid[index] as [Step, Operation])[0], outcome.ok ? { ...outcome, result: plainResult(outcome.op, outcome.result) } : outcome));
  } catch (error) {
    for (const [step] of valid) outcomes.set(step, { op: step.op, ok: false, error: told(error) });
  }
  return steps.map((step) => outcomes.get(step) as Outcome);
}

/** Runs a list of operations for any mix of projects. The results keep the order of the list. */
export async function runBatch(operations: readonly Operation[], parts: Parts): Promise<Outcome[]> {
  const { tools, plain } = parts;
  operations.forEach(({ op }, index) => {
    if (!Object.hasOwn(tools, op)) throw new Error(`Operation #${String(index)} is unknown: "${op}". Nothing was executed. Known operations: ${Object.keys(tools).join(', ')}`);
  });
  const plainSteps: Step[] = [];
  const encrypted = new Map<string, Step[]>();
  /** Whether an id belongs to a project without encryption. */
  const kinds = new Map<string, boolean>();
  const single: Step[] = [];
  const last: Step[] = [];
  for (const [index, operation] of operations.entries()) {
    const step: Step = { ...operation, index };
    const id = operation.args['project_id'];
    if (OVERVIEWS.includes(step.op)) last.push(step);
    else if (step.op === 'create_project') (plain !== undefined && step.args['encrypted'] === false ? plainSteps : single).push(step);
    else if (typeof id !== 'string') single.push(step);
    else if (kinds.get(id) ?? await plain?.has(id) ?? false) {
      kinds.set(id, true);
      plainSteps.push(step);
    } else {
      kinds.set(id, false);
      encrypted.set(id, [...encrypted.get(id) ?? [], step]);
    }
  }
  const outcomes: Outcome[] = [];
  const keep = (steps: readonly Step[], results: readonly Outcome[]): void => { steps.forEach(({ index }, position) => { outcomes[index] = results[position] as Outcome; }); };
  for (const step of single) keep([step], [liftMark(await attempt(step, tools))]);
  for (const [id, steps] of encrypted) keep(steps, await runEncrypted(id, steps, parts));
  if (plainSteps.length > 0) keep(plainSteps, await runPlain(plainSteps, plain as PlainProjects, tools));
  for (const step of last) keep([step], [await attempt(step, tools)]);
  const lastShown = new Map<string, string>();
  return outcomes.map((outcome, index) => (outcome.ok ? { ...outcome, result: withoutShownInstruction(outcome.result, (operations[index] as Operation).args, lastShown) } : outcome));
}
