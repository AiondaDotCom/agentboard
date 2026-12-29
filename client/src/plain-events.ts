import type { BoardEvent } from '../../src/types.js';
import { TamperError, type Workspace } from './project.js';

const QUERY = 'subscription { boardEventAdded { id kind projectId ticketId ticketTitle actorName detail timestamp } }';

/** An event in a project without encryption, in the words of encrypted ones. */
export interface PlainEvent {
  readonly project: string;
  readonly encrypted: false;
  readonly action: string;
  readonly ticketId: string | null;
  readonly ticket?: { readonly id: string; readonly title: string };
  readonly agent: string;
  readonly details: string;
  readonly timestamp: string;
}

/**
 * Follows everything that happens in projects without encryption. The numbers of the
 * events show what was missed while the connection was down, and that is loaded then.
 */
export function followPlain({ api, directory }: Workspace, onEvent: (event: PlainEvent) => void, onProblem: (error: unknown) => void): () => void {
  let last: number | undefined;
  let queue: Promise<void> = Promise.resolve();
  const page = (before?: number): Promise<BoardEvent[]> => api.call('GET', `/events${before === undefined ? '' : `?before=${String(before)}`}`);

  const show = ({ kind, projectId, ticketId, ticketTitle, actorName, detail, timestamp }: BoardEvent): void => {
    if (projectId === null) return;
    if (directory.isEncrypted(projectId)) {
      onProblem(new TamperError(`it reports events of the encrypted project ${projectId} as readable`));
      return;
    }
    onEvent({ project: projectId, encrypted: false, action: kind, ticketId, ...(ticketId === null ? {} : { ticket: { id: ticketId, title: ticketTitle } }), agent: actorName, details: detail, timestamp });
  };

  /** Everything after the last event. The first time, only where to start. */
  const catchUp = async (): Promise<void> => {
    // Tells which projects can never have readable events
    await directory.load().catch(onProblem);
    let events = await page();
    if (last === undefined) { last = events[0]?.id ?? 0; return; }
    const missed: BoardEvent[] = [];
    let lowest = Number.MAX_SAFE_INTEGER;
    while (events.length > 0) {
      // Otherwise the server could keep this going forever
      for (const { id } of events) {
        if (!Number.isSafeInteger(id) || id >= lowest) throw new TamperError('the numbers of its events do not go down');
        lowest = id;
      }
      const fresh = events.filter(({ id }) => id > (last as number));
      missed.push(...fresh);
      if (fresh.length < events.length) break;
      events = await page((events.at(-1) as BoardEvent).id);
    }
    for (const event of missed.reverse()) {
      last = event.id;
      show(event);
    }
  };
  const inOrder = (work: () => Promise<void>): void => { queue = queue.then(work).catch(onProblem); };

  return api.subscribe(QUERY, {}, (data) => {
    const { boardEventAdded } = data as { boardEventAdded: Omit<BoardEvent, 'id'> & { id: string } };
    inOrder(async () => {
      const id = Number(boardEventAdded.id);
      if (last !== undefined && id <= last) return;
      if (last === undefined || id !== last + 1) { await catchUp(); return; }
      last = id;
      show({ ...boardEventAdded, id });
    });
  }, () => { inOrder(catchUp); });
}
