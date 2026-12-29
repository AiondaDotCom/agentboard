import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import express, { Router, type Request, type Response } from 'express';
import type { BoardTicket } from '../../src/e2e/board.js';
import type { DraftVersion } from '../../src/e2e/attachments.js';
import { PREVIEW_CSP, previewPage } from '../../src/services/html-drafts.js';
import { htmlOf, pngOf } from './attachment-view.js';
import type { Project } from './project.js';

interface Place { readonly project: Project; readonly ticketId: string; readonly draftId: string; readonly version: number; /** Of the entry that saved this version. */ readonly hash: string }

const INVALID_HTML = '<p>This draft cannot be shown, because its content is not valid.</p>';
/** Browsers show an image even with an error status, so the person sees why it is missing. */
const INVALID_IMAGE = '<svg xmlns="http://www.w3.org/2000/svg" width="390" height="120"><rect width="100%" height="100%" fill="#fff"/><text x="16" y="64" font-family="sans-serif" font-size="16" fill="#a3162b">This screenshot is not valid</text></svg>';

/**
 * Shows drafts without the token of the local board: images, frames and new tabs
 * cannot send it, and a draft must never get hold of it. Every version has a
 * random address of its own that opens nothing else and ends with this program. After
 * a restored backup the same number can stand for other content: that gets another address.
 */
export class Previews {
  private readonly addresses = new Map<string, string>();
  private readonly places = new Map<string, Place>();

  pathOf(place: Place): string {
    const key = [place.project.id, place.ticketId, place.draftId, place.version, place.hash].join('/');
    const known = this.addresses.get(key);
    const secret = known ?? randomBytes(32).toString('base64url');
    this.addresses.set(key, secret);
    this.places.set(secret, place);
    return `/draft/${secret}`;
  }

  /** All addresses end, as soon as the board is locked. */
  clear(): void {
    this.addresses.clear();
    this.places.clear();
  }

  routes(): Router {
    const router = Router();
    router.get('/draft/:secret', this.show((req, res, { project }, version) => {
      const isDark = req.query['theme'] === 'dark';
      const send = (status: number, html: string): void => { res.status(status).type('html').send(previewPage(html, isDark)); };
      try { send(200, htmlOf(project, version)); } catch { send(422, INVALID_HTML); }
    }));
    router.get('/draft/:secret/screenshots/:id', this.show((req, res, { project }, version) => {
      try {
        const png = pngOf(project, version, String(req.params['id']));
        if (png === undefined) notFound(res);
        else res.type('png').send(png);
      } catch {
        res.status(422).type('svg').send(INVALID_IMAGE);
      }
    }));
    return router;
  }

  private show(answer: (req: Request, res: Response, place: Place, version: DraftVersion) => void): express.RequestHandler {
    return (req, res): void => {
      res.setHeader('Content-Security-Policy', PREVIEW_CSP);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('Cache-Control', 'no-store');
      const place = this.places.get(String(req.params['secret']));
      const version = place === undefined ? undefined : versionOf(place);
      if (place === undefined || version === undefined) notFound(res);
      else answer(req, res, place, version);
    };
  }
}

const notFound = (res: Response): void => { res.status(404).type('text').send('This preview no longer exists'); };

/** Looked up each time: an address must not outlive its ticket. */
function versionOf({ project, ticketId, draftId, version, hash }: Place): DraftVersion | undefined {
  const ticket: BoardTicket | undefined = project.state.deleted === null ? project.state.tickets.get(ticketId) : undefined;
  const found = ticket?.deleted === null ? ticket.drafts.find(({ id }) => id === draftId)?.versions[version - 1] : undefined;
  return found?.hash === project.hashOf(hash) ? found : undefined;
}

/** For agents, which have no local board: only previews, only on this computer. */
export class PreviewServer {
  readonly previews = new Previews();
  private origin: Promise<string> | undefined;

  /** Starts with the first draft. An agent without drafts opens no port. */
  start(): Promise<string> {
    this.origin ??= new Promise((resolve, reject) => {
      const app = express();
      app.disable('x-powered-by');
      const server = app.listen(0, '127.0.0.1', () => { resolve(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}`); });
      server.on('error', reject);
      // Must not keep the program alive when the agent is gone
      server.unref();
      app.use((req, res, next) => {
        if (req.headers.host === `127.0.0.1:${String(req.socket.localPort)}`) next();
        else notFound(res);
      });
      app.use(this.previews.routes());
      app.use((_req, res) => { notFound(res); });
    });
    return this.origin;
  }
}
