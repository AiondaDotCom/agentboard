import { randomUUID } from 'node:crypto';
import type { Express, Request, RequestHandler } from 'express';
import { BoardRuleError } from '../../src/e2e/board.js';
import { message, MessageError, type Message } from './message.js';
import type { Workspace } from './project.js';
import { TakeOver, targetOf, type Dialog, type Option } from './take-over.js';

/** Takeovers from the local board. The steps are those of the command line, only the questions appear in the browser. */

type Action = 'continue' | 'reject' | 'delete';
type Answer = boolean | string | string[];
/** Instead of an answer: the owner closed the question. */
const CANCELLED = null;
interface Question {
  readonly number: number;
  readonly kind: 'confirm' | 'choose' | 'members' | 'secret';
  readonly text: Message;
  /** Name of the button for a yes. */
  readonly action?: string;
  readonly options?: readonly Option[];
}
export interface RunView {
  /** Goes back with every answer. Questions of all runs have the same numbers. */
  readonly id: string;
  readonly action: Action;
  readonly status: 'working' | 'asking' | 'done' | 'failed';
  /** Everything said since the last answer. */
  readonly messages: readonly Message[];
  readonly question: Question | null;
  readonly progress: { readonly done: number; readonly total: number } | null;
}

const STOPPED = 'Agentboard was locked. Unlock it to continue';

function fits(value: unknown, { kind, options = [] }: Question): value is Answer {
  const isOption = (id: unknown): boolean => options.some((option) => option.id === id);
  switch (kind) {
    case 'confirm': return typeof value === 'boolean';
    case 'choose': return isOption(value);
    case 'members': return Array.isArray(value) && value.every(isOption);
    case 'secret': return typeof value === 'string' && value !== '';
  }
}

/** One takeover in progress. Waits for the browser as long as needed. */
class Run implements Dialog {
  readonly id = randomUUID();
  readonly finished: Promise<void>;
  private status: 'working' | 'done' | 'failed' = 'working';
  private messages: Message[] = [];
  private steps: RunView['progress'] = null;
  private open: { question: Question; resolve: (answer: Answer) => void; reject: (error: Error) => void } | undefined;
  private asked = 0;
  private stopped = false;

  constructor(readonly action: Action, work: (dialog: Dialog, askAdminKey: () => Promise<string>) => Promise<void>, onError: (error: unknown) => void) {
    this.finished = work(this, () => this.ask({ kind: 'secret', text: message('Admin key'), action: 'Delete for good' }) as Promise<string>).then(
      () => { this.end('done'); },
      (error: unknown) => {
        this.messages.push(...(error instanceof MessageError ? error.messages : [message((error as Error).message)]));
        this.end('failed');
        if (!this.stopped && !(error instanceof MessageError)) onError(error);
      },
    );
  }

  get isActive(): boolean { return this.status === 'working'; }

  view(): RunView {
    const question = this.open?.question ?? null;
    return { id: this.id, action: this.action, status: question === null ? this.status : 'asking', messages: this.messages, question, progress: this.steps };
  }

  answer(run: unknown, number: unknown, value: unknown): void {
    if (run !== this.id || this.open === undefined || this.open.question.number !== number) throw new BoardRuleError('changed', 'This question was already answered');
    const { question, resolve, reject } = this.open;
    if (value !== CANCELLED && !fits(value, question)) throw new BoardRuleError('invalid', 'This is not an answer to the question');
    this.open = undefined;
    this.messages = [];
    if (value !== CANCELLED) resolve(value);
    // To say no is an answer the takeover knows
    else if (question.kind === 'confirm') resolve(false);
    else reject(new MessageError(message('Stopped. You can continue later.')));
  }

  /** The keys must not be used any longer. */
  stop(): void {
    this.stopped = true;
    this.open?.reject(new Error(STOPPED));
  }

  // ---- What the takeover says and asks ----

  say(...messages: readonly Message[]): void {
    this.steps = null;
    this.messages.push(...messages);
  }

  confirm(text: Message, action: string): Promise<boolean> {
    return this.ask({ kind: 'confirm', text, action }) as Promise<boolean>;
  }

  choose(text: Message, options: readonly Option[]): Promise<string> {
    return this.ask({ kind: 'choose', text, options }) as Promise<string>;
  }

  chooseMembers(text: Message, options: Parameters<Dialog['chooseMembers']>[1]): Promise<readonly string[]> {
    return this.ask({ kind: 'members', text, options }) as Promise<string[]>;
  }

  progress(done: number, total: number): void {
    if (this.stopped) throw new Error(STOPPED);
    this.steps = { done, total };
  }

  private ask(question: Omit<Question, 'number'>): Promise<Answer> {
    if (this.stopped) return Promise.reject(new Error(STOPPED));
    this.steps = null;
    return new Promise((resolve, reject) => { this.open = { question: { ...question, number: ++this.asked }, resolve, reject }; });
  }

  private end(status: 'done' | 'failed'): void {
    this.status = status;
    this.open = undefined;
    this.steps = null;
  }
}

export interface SourceView {
  readonly id: string;
  readonly name: string;
  /** `unknown`: only the server says so. */
  readonly status: 'readable' | 'running' | 'released' | 'purged' | 'unknown';
  readonly projectId: string | null;
}

/** All takeovers since unlocking, one for each project. */
export class TakeOverRuns {
  private readonly runs = new Map<string, Run>();

  constructor(private readonly onError: (error: unknown) => void, private readonly onEnd: () => Promise<void>) {}

  start(workspace: Workspace, sourceId: string, action: unknown): RunView {
    const active = this.runs.get(sourceId);
    if (active?.isActive === true) {
      // The same step again, for example from another tab
      if (active.action === action) return active.view();
      throw new BoardRuleError('changed', 'Another step of this takeover is still open. Finish it first');
    }
    if (action !== 'continue' && action !== 'reject' && action !== 'delete') throw new BoardRuleError('invalid', 'Unknown step');
    const run = new Run(action, (dialog, askAdminKey) => {
      const takeOver = new TakeOver(workspace, sourceId, dialog);
      if (action === 'continue') return takeOver.run();
      return action === 'reject' ? takeOver.reject() : takeOver.deleteSource(askAdminKey);
    }, this.onError);
    this.runs.set(sourceId, run);
    void run.finished.then(this.onEnd).catch(this.onError);
    return run.view();
  }

  view(sourceId: string): RunView | null {
    return this.runs.get(sourceId)?.view() ?? null;
  }

  answer(sourceId: string, id: unknown, number: unknown, value: unknown): RunView {
    const run = this.runs.get(sourceId);
    if (run === undefined) throw new BoardRuleError('not_found', 'This takeover is not open here. Start it again');
    run.answer(id, number, value);
    return run.view();
  }

  stop(): void {
    for (const run of this.runs.values()) run.stop();
    this.runs.clear();
  }
}

/** Names come from the server. How far a takeover is follows from the signed chains. */
export async function listSources(workspace: Workspace): Promise<SourceView[]> {
  const known = await workspace.refresh();
  const sources = await workspace.api.call<{ id: string; name: string; takenOver?: unknown }[]>('GET', '/takeovers');
  return sources.map(({ id, name, takenOver }) => {
    const project = targetOf([...known, ...workspace.purged], id, workspace.directory.decided);
    // The archive can outlive the new project
    const status = project?.state.purged === true ? 'purged' : project?.state.takeover?.status as 'running' | 'released' | undefined;
    return { id, name, status: status ?? (takenOver === undefined ? 'readable' : 'unknown'), projectId: project?.id ?? null };
  });
}

export function takeOverRoutes(app: Express, runs: TakeOverRuns, workspace: () => Workspace, answer: (work: (req: Request) => unknown) => RequestHandler): void {
  const source = (req: Request): string => String(req.params['id']);
  app.get('/api/local/takeovers', answer(() => listSources(workspace())));
  app.get('/api/local/takeovers/:id', answer((req) => runs.view(source(req))));
  app.post('/api/local/takeovers/:id', answer((req) => runs.start(workspace(), source(req), (req.body as { action?: unknown }).action)));
  app.post('/api/local/takeovers/:id/answer', answer((req) => {
    const { run, question, value } = req.body as { run?: unknown; question?: unknown; value?: unknown };
    return runs.answer(source(req), run, question, value);
  }));
}
