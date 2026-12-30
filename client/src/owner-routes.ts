import type { Express, Request, RequestHandler } from 'express';
import type { ChainHead } from '../../src/e2e/entry.js';
import { confirmFormerPlain, formerPlain } from './former-plain.js';
import type { OwnerDoor } from './owner.js';
import { ownerStatus, removeComputer } from './owner-projects.js';
import type { Workspace } from './project.js';
import { Restore } from './restore.js';
import type { Identity } from './store.js';

/** They work although the board shows a problem: this is how the owner solves it. */
export const OWNER_ROUTES = '/api/local/owner';

export type KeyDoor = Pick<OwnerDoor, 'prepareChange' | 'change' | 'renewComputer' | 'beginJoin' | 'join'>;

/** New keys of the owner, project by project, and the computers. Only for the person at the local board. */
export function ownerKeyRoutes(app: Express, door: KeyDoor, answer: (work: (req: Request) => unknown) => RequestHandler, workspace: () => Workspace, enter: (identity: Identity) => Promise<unknown>): void {
  app.get(OWNER_ROUTES, answer(() => ownerStatus(workspace())));
  app.post(`${OWNER_ROUTES}/offer`, answer((req) => door.prepareChange(String((req.body as { code?: string }).code))));
  app.post(`${OWNER_ROUTES}/change`, answer(async (req) => {
    const { password, phrase, passkeys, admin_key: adminKey } = req.body as Omit<Parameters<KeyDoor['change']>[0], 'adminKey'> & { admin_key: string };
    return enter(await door.change({ password, phrase, passkeys, adminKey }));
  }));
  app.post(`${OWNER_ROUTES}/join/offer`, answer((req) => {
    const { code, factors, keep } = req.body as { code?: string; factors: Parameters<KeyDoor['beginJoin']>[1]; keep?: string };
    return door.beginJoin(String(code), factors, keep === 'other' ? 'other' : 'own');
  }));
  app.post(`${OWNER_ROUTES}/join`, answer(async (req) => {
    const { password, phrase, passkeys, admin_key: adminKey } = req.body as Omit<Parameters<KeyDoor['join']>[0], 'adminKey'> & { admin_key: string };
    return enter(await door.join({ password, phrase, passkeys, adminKey }));
  }));
  app.post(`${OWNER_ROUTES}/projects/:id`, answer(async (req) => {
    const { confirmed, head, orders } = req.body as { confirmed: string[]; head: ChainHead; orders?: string[] };
    const seen = await new Restore(workspace()).requireUndisputed(String(req.params['id']), orders, head);
    const project = await workspace().open(String(req.params['id']));
    await project.changeOwner(new Set(confirmed), head, [], seen);
  }));
  app.get(`${OWNER_ROUTES}/plain`, answer(() => formerPlain(workspace())));
  app.post(`${OWNER_ROUTES}/plain`, answer((req) => confirmFormerPlain(workspace(), (req.body as { projects: { id: string; name: string }[] }).projects)));
  app.delete(`${OWNER_ROUTES}/computers/:id`, answer((req) => removeComputer(workspace(), String(req.params['id']))));
  app.post(`${OWNER_ROUTES}/computer`, answer(async () => enter(await door.renewComputer())));
}
