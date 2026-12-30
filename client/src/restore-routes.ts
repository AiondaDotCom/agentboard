import { createHash } from 'node:crypto';
import type { Express, Request, RequestHandler } from 'express';
import type { Entry } from '../../src/e2e/entry.js';
import { titleField } from '../../src/e2e/board.js';
import { fingerprint } from '../../src/e2e/keys.js';
import { OWNER_ROUTES } from './owner-routes.js';
import { Chain } from './chain.js';
import { Past, serverEntries } from './past.js';
import { isNewer, readHistory, titlesOf, type ChangeView } from './reading.js';
import type { Workspace } from './project.js';
import { Rescue } from './rescue.js';
import { Restore, waitingProjects, type Decision, type ProjectRestore, type RestoreView, type Shown } from './restore.js';
import type { Identity } from './store.js';

/** They work although the board shows a problem: this is how the owner solves it. */
export const RESTORE_ROUTES = `${OWNER_ROUTES}/restore`;

/** Names for ids. */
interface Choices { readonly columns: readonly { readonly id: string; readonly title: string }[]; readonly tickets: Readonly<Record<string, string>> }
export interface RestorePage extends RestoreView {
  readonly server: string;
  /** Of the owner keys, to compare with the sheet. */
  readonly fingerprint: string;
  readonly projects: readonly (ProjectRestore & Choices & { readonly missingPeriods: readonly Period[]; readonly disputed: boolean })[];
  /** Nothing is left to decide there. */
  readonly closed: readonly { readonly id: string; readonly name: string }[];
  /** This computer has them, but the server did not take them, for example because its owner keys are others. */
  readonly refused: readonly { readonly id: string; readonly name: string }[];
}
/** When a project key was in use: a number says nothing to a person. */
interface Period { readonly epoch: number; readonly from: string; readonly until: string }
interface History extends Choices { readonly periods: readonly Period[]; readonly name: string | undefined; readonly changes: readonly ChangeView[] }

function periodsOf(entries: readonly Entry[]): Period[] {
  return [...new Set(entries.map((entry) => entry.epoch))].map((epoch) => {
    const times = entries.filter((entry) => entry.epoch === epoch).map((entry) => new Date(entry.time).toISOString());
    return { epoch, from: times[0] as string, until: times.at(-1) as string };
  });
}

function historyOf(entries: readonly Entry[], { board, changes }: Pick<ReturnType<typeof readHistory>, 'board' | 'changes'>): History {
  if (isNewer(board)) return { changes, periods: periodsOf(entries), name: undefined, columns: [], tickets: {} };
  const { columns, texts, tickets } = board;
  const titles = titlesOf(changes);
  return {
    changes, periods: periodsOf(entries), name: texts['name'] ?? changes.filter(({ kind, texts: { name } }) => kind.startsWith('project.') && name !== undefined).at(-1)?.texts['name'],
    columns: columns.map((column) => ({ id: column, title: texts[titleField(column)] ?? column })),
    tickets: Object.fromEntries([...tickets.values()].filter(({ deleted }) => deleted === null).map((ticket) => [ticket.id, ticket.texts['title'] ?? titles.get(ticket.id) ?? ticket.id])),
  };
}

/** The history the server goes on with, also while the project is locked. */
async function serverHistory({ api, identity }: Workspace, id: string): Promise<History> {
  const { entries, keys } = await serverEntries(api, id);
  const chain = Chain.start(id, identity).with(entries.map(({ entry }) => entry));
  return historyOf(chain.entries, readHistory(chain, (_, { seq }) => entries[seq - 1]?.blocks ?? [], keys, identity));
}

/** Who could read a project before it was closed. Its closing entry only names those that were set up again by then. */
function membersBefore(entries: readonly Entry[]): string[] {
  const lists = entries.flatMap(({ admin }) => (admin?.close === undefined && admin?.access !== undefined ? [admin.access] : []));
  return (lists.at(-1)?.members ?? []).filter(({ computer }) => computer !== true).map(({ agentId }) => agentId);
}

async function page(workspace: Workspace): Promise<RestorePage> {
  const { api, identity, store } = workspace;
  const view = await new Restore(workspace).view();
  const { projects: known } = await new Restore(workspace).status();
  const projects = await Promise.all(view.projects.map(async (project) => {
    if (project.histories.length === 0 || project.head === null) return { ...project, columns: [], tickets: {}, missingPeriods: [], disputed: false };
    const { columns, tickets, changes, periods } = await serverHistory(workspace, project.id);
    // What the current history has on its own is lost if another one is chosen
    const others = project.histories.filter(({ current }) => !current).map(({ common }) => common);
    const split = others.reduce((a, b) => (b.seq < a.seq ? b : a), others[0] ?? { seq: Infinity, hash: '' });
    const own = changes.filter(({ seq }) => seq > split.seq);
    const histories = project.histories.map((history) => (history.current && others.length > 0 ? { ...history, common: split, from: own[0]?.time ?? history.until, changes: own } : history));
    return { ...project, disputed: project.histories.some(({ current, orders }) => current && orders.length > 0), histories, columns, tickets, missingPeriods: periods.filter(({ epoch }) => project.missingEpochs.includes(epoch)) };
  }));
  const shown = new Set(view.projects.map(({ id }) => id));
  const former = new Map<string, string[]>();
  const listed = new Set(known.map(({ id }) => id));
  const others = store.projectIds().filter((id) => !shown.has(id)).map((id) => {
    const entries = store.entries(id);
    for (const agentId of membersBefore(entries)) former.set(agentId, [...former.get(agentId) ?? [], id]);
    return { id, name: historyOf(entries, new Past(id, api, store, identity).read(entries)).name ?? id };
  });
  const agents = view.agents.map((agent) => ({ ...agent, projects: [...agent.projects, ...former.get(agent.id) ?? []] }));
  return { ...view, server: identity.server, fingerprint: fingerprint(identity.owner), projects, agents, closed: others.filter(({ id }) => listed.has(id)), refused: others.filter(({ id }) => !listed.has(id)) };
}

/** Cheap enough to ask every few seconds. `state` changes as soon as somebody has brought back something. */
async function progress(workspace: Workspace): Promise<{ open: number; agents: number; targets: number; unknown: number; disputed: readonly string[]; keyless: readonly string[]; state: string }> {
  const waiting = await waitingProjects(workspace);
  const restore = new Restore(workspace);
  const status = await restore.status();
  const sources = await workspace.api.call<{ takenOver?: { candidates?: string[] } }[]>('GET', '/takeovers');
  const targets = sources.filter(({ takenOver }) => takenOver?.candidates !== undefined).length;
  const listed = new Set(status.projects.map(({ id }) => id));
  const unknown = workspace.store.projectIds().filter((id) => !listed.has(id)).length;
  // Also without a restore: whoever has a former key could have deleted something, or ended a restore
  const disputed = status.projects.filter((project) => !project.open && (project.disputed || restore.isDisputedHere(project.id))).map(({ id }) => id);
  // Nobody can write there, or change it to new owner keys, before the owner has given up the key
  const keyless = status.projects.filter(({ open, missing }) => !open && missing.epochs.length > 0).map(({ id }) => id);
  return { open: waiting.size, agents: status.agents.length, targets, unknown, disputed, keyless, state: createHash('sha256').update(JSON.stringify([...waiting, targets, status])).digest('hex') };
}

/** Leads the owner through a restored backup of the server. Only for the person at the local board. */
export function restoreRoutes(app: Express, answer: (work: (req: Request) => unknown) => RequestHandler, workspace: () => Workspace, enter: (identity: Identity) => Promise<unknown>): void {
  const id = (req: Request): string => String(req.params['id']);
  app.get(RESTORE_ROUTES, answer(() => page(workspace())));
  app.get(`${RESTORE_ROUTES}/status`, answer(() => progress(workspace())));
  app.post(`${RESTORE_ROUTES}/projects/:id/choice`, answer((req) => {
    const { hash, orders, set, head } = req.body as Shown & { hash: string; orders?: string[] };
    return new Restore(workspace()).choose(id(req), hash, orders, { set, head });
  }));
  app.post(`${RESTORE_ROUTES}/projects/:id/close`, answer(async (req) => {
    const { head, computers, orders, accept_lost: acceptLost, accept_gaps: acceptGaps, accept_only_here: acceptOnlyHere, confirm_owner: confirmOwner } = req.body as Decision & { accept_lost?: boolean; accept_gaps?: boolean; accept_only_here?: string; confirm_owner?: boolean };
    await new Restore(workspace()).close(id(req), { head, computers, orders, acceptLost, acceptGaps, acceptOnlyHere, confirmOwner });
  }));
  app.post(`${RESTORE_ROUTES}/projects/:id/give-up`, answer((req) => new Restore(workspace()).giveUp(id(req), (req.body as { source: string | null }).source)));
  app.get(`${RESTORE_ROUTES}/projects/:id/unchecked`, answer((req) => new Rescue(workspace()).view(id(req))));
  app.post(`${RESTORE_ROUTES}/projects/:id/rescue`, answer(async (req) => {
    const { digest, name, tickets, accept_missing: acceptMissing } = req.body as { digest: string; name: string; tickets: string[]; accept_missing?: boolean };
    return { id: (await new Rescue(workspace()).bring({ id: id(req), digest }, name, tickets, acceptMissing)).id };
  }));
  app.post(`${RESTORE_ROUTES}/sources/:id/target`, answer((req) => new Restore(workspace()).chooseTarget(id(req), (req.body as { project_id: string }).project_id)));
  // The alarm of the board ends with what was decided
  app.post(`${RESTORE_ROUTES}/finish`, answer(() => enter(workspace().identity)));
  app.post(`${RESTORE_ROUTES}/agents/:id/unblock`, answer((req) => new Restore(workspace()).unblock(id(req), (req.body as { fingerprint: string }).fingerprint)));
  app.post(`${RESTORE_ROUTES}/agents/:id/checks`, answer((req) => new Restore(workspace()).grant(id(req), (req.body as { projects: string[] }).projects)));
}
