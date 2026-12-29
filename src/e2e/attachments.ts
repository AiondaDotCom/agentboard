import type { ChainChange, ChainEntry, ChainHead } from './chain.js';
import { checkContent, claimId, ORIGIN, rule, ticketOf, type BoardState, type BoardTicket, type Deletion, type EntryContents, type Step } from './board.js';
import { E2eError } from './encoding.js';
import { lostEnvelope } from './restore.js';
import { envelopeHash, isEnvelopeSigned, parseEnvelope, type Envelope } from './envelope.js';
import type { PublicKeys } from './keys.js';

/**
 * HTML drafts, their screenshots and process diagrams of a ticket. Every change of
 * an existing version names the entry that saved it. So a review or an approval is
 * for exactly this content, and nobody deletes a version he has not seen.
 */

/** A saved version. `seq` and `hash` are those of its entry. */
export interface AttachmentVersion extends ChainHead {
  readonly author: string;
  readonly time: number;
  /** `title`, for a process diagram `diagram`, and `origin` if it was taken over. Empty if the content is gone. */
  readonly sealed: Readonly<Record<string, Envelope>>;
}

export interface BoardScreenshot { readonly id: string; readonly author: string; readonly time: number; readonly info: Envelope | null; readonly origin: Envelope | null; readonly file: string }

export interface DraftVersion extends AttachmentVersion {
  /** Hash of the envelope with the HTML. */
  readonly file: string;
  readonly screenshots: readonly BoardScreenshot[];
  readonly review: { readonly author: string; readonly time: number; readonly text: Envelope | null } | null;
  readonly approvedAt: number | null;
}

export interface BoardDraft { readonly id: string; readonly versions: readonly DraftVersion[]; readonly reviews: number }
export interface BoardDiagram { readonly id: string; readonly versions: readonly AttachmentVersion[]; readonly deleted: Deletion | null }

interface Kind {
  readonly objectType: string;
  readonly sealed: readonly string[];
  readonly plain?: readonly string[];
  /** Too large to travel with the entry. Only its hash is there, the envelope is a file of its own. */
  readonly file?: string;
  /** Names the version it is for. */
  readonly refers?: true;
}

const KINDS: ReadonlyMap<string, Kind> = new Map<string, Kind>([
  ['draft.save', { objectType: 'draft', sealed: ['title'], file: 'html' }],
  ['draft.screenshot', { objectType: 'screenshot', sealed: ['info'], plain: ['draft'], file: 'png', refers: true }],
  ['draft.review', { objectType: 'draft', sealed: ['review'], refers: true }],
  ['draft.approve', { objectType: 'draft', sealed: [], refers: true }],
  ['diagram.save', { objectType: 'diagram', sealed: ['diagram', 'title'] }],
  ['diagram.delete', { objectType: 'diagram', sealed: [], refers: true }],
]);

const KIB = 1024;
/** Bytes before the encryption. What the content must look like is checked by the clients. */
const SIZES: Readonly<Record<string, number>> = { title: KIB, info: KIB, origin: 128 * KIB, review: 64 * KIB, diagram: 256 * KIB, html: 512 * KIB, png: 6 * KIB * KIB };
const TAG_LENGTH = 16;
export const MAX_SCREENSHOTS = 16;

export const isAttachment = (kind: string): boolean => KINDS.has(kind);

function checkSize(field: string, { ct }: Envelope): void {
  rule(Buffer.byteLength(ct, 'base64') - TAG_LENGTH <= (SIZES[field] as number), 'invalid', `"${field}" is too large`);
}

const sameFields = (given: object | undefined, expected: readonly string[]): boolean => JSON.stringify(Object.keys(given ?? {}).sort()) === JSON.stringify([...expected].sort());

/** Form, place, author and size of the change. Returns the envelopes that travel with it. */
function checkChange(step: Step, kind: Kind, version: number): Readonly<Record<string, Envelope>> {
  const { entry, change, content } = step;
  const { sealed = {} } = change;
  const expected = [...kind.sealed, ...(kind.file === undefined ? [] : [kind.file]), ...(entry.takeover === true ? [ORIGIN] : [])];
  rule(sameFields(sealed, expected) && sameFields(change.plain, kind.plain ?? []), 'invalid', 'Unexpected fields for this kind of change');
  const inline = Object.fromEntries(Object.entries(sealed).filter(([field]) => field !== kind.file));
  checkContent({ ...step, change: { ...change, sealed: inline } }, kind.objectType, {});
  if (content === null) return Object.fromEntries(Object.keys(inline).map((field) => [field, lostEnvelope(step, { version: version - 1 })]));
  const envelopes = { ...content.sealed };
  for (const [field, envelope] of Object.entries(envelopes)) {
    checkSize(field, envelope);
    rule(envelope.version === version, 'outdated', 'It was changed in the meantime. Read the latest version first');
  }
  return envelopes;
}

/** The version a change names. `latest` refuses all others. */
function versionIndex(versions: readonly AttachmentVersion[], { refers }: ChainChange, latest: boolean): number {
  const index = versions.findIndex(({ seq, hash }) => seq === refers?.seq && hash === refers.hash);
  rule(index >= 0, 'outdated', 'This version does not exist');
  rule(!latest || index === versions.length - 1, 'outdated', 'There is a newer version. Read it first');
  return index;
}

const replaced = <T extends { readonly id: string }>(items: readonly T[], item: T): T[] =>
  (items.some(({ id }) => id === item.id) ? items.map((other) => (other.id === item.id ? item : other)) : [...items, item]);

function saved(step: Step, kind: Kind, before: readonly AttachmentVersion[]): AttachmentVersion {
  const { seq, hash, time, author } = step.deletion;
  if (before.length === 0) claimId(step.draft, step.change.objectId);
  // Otherwise the entry would not say which of the two is meant
  rule(before.at(-1)?.seq !== seq, 'invalid', 'One entry can save one version only');
  return { seq, hash, time, author, sealed: checkChange(step, kind, before.length + 1) };
}

function changeDiagram(step: Step, kind: Kind, ticket: BoardTicket): Partial<BoardTicket> {
  const { change, deletion } = step;
  const known = ticket.diagrams.find(({ id }) => id === change.objectId);
  rule(known === undefined ? change.kind === 'diagram.save' : known.deleted === null, 'not_found', 'Diagram not found');
  const diagram = known ?? { id: change.objectId, versions: [], deleted: null };
  if (change.kind === 'diagram.save') return { diagrams: replaced(ticket.diagrams, { ...diagram, versions: [...diagram.versions, saved(step, kind, diagram.versions)] }) };
  checkChange(step, kind, 0);
  versionIndex(diagram.versions, change, true);
  return { diagrams: replaced(ticket.diagrams, { ...diagram, deleted: deletion }) };
}

function changeDraft(step: Step, kind: Kind, ticket: BoardTicket): Partial<BoardTicket> {
  const { change, content, deletion: { time, author } } = step;
  const isScreenshot = change.kind === 'draft.screenshot';
  if (isScreenshot) claimId(step.draft, change.objectId);
  if (isScreenshot && content === null) return {};
  const id = isScreenshot ? content?.plain?.['draft']?.value : change.objectId;
  const known = ticket.drafts.find((draft) => draft.id === id);
  if (change.kind === 'draft.save') {
    const { id: draftId, versions, reviews } = known ?? { id: change.objectId, versions: [], reviews: 0 };
    const version = saved(step, kind, versions);
    return { drafts: replaced(ticket.drafts, { id: draftId, reviews, versions: [...versions, { ...version, file: change.sealed?.['html'] as string, screenshots: [], review: null, approvedAt: null }] }) };
  }
  rule(known !== undefined, 'not_found', 'Draft not found');
  const index = versionIndex(known.versions, change, !isScreenshot);
  const update = (changes: Partial<DraftVersion>, reviews = known.reviews): Partial<BoardTicket> =>
    ({ drafts: replaced(ticket.drafts, { ...known, reviews, versions: known.versions.map((version, position) => (position === index ? { ...version, ...changes } : version)) }) });
  const { screenshots, approvedAt } = known.versions[index] as DraftVersion;
  if (isScreenshot) {
    const { info, origin = null } = checkChange(step, kind, 1);
    rule(screenshots.length < MAX_SCREENSHOTS, 'invalid', `At most ${String(MAX_SCREENSHOTS)} screenshots per draft version`);
    return update({ screenshots: [...screenshots, { id: change.objectId, author, time, info: info as Envelope, origin, file: change.sealed?.['png'] as string }] });
  }
  const { review } = checkChange(step, kind, known.reviews + 1);
  if (change.kind === 'draft.review') return update({ review: { author, time, text: review as Envelope } }, known.reviews + 1);
  rule(approvedAt === null, 'invalid', 'This version is already approved');
  return update({ approvedAt: time });
}

export function applyAttachment(step: Step): void {
  const { draft, entry, change, content } = step;
  const kind = KINDS.get(change.kind) as Kind;
  const ticket = ticketOf(step, change.parentId ?? '');
  rule(ticket.deleted === null, 'invalid', 'The ticket is deleted');
  rule((change.refers !== undefined) === (kind.refers === true), 'invalid', 'This kind of change must name a version, or must not');
  const changed = kind.objectType === 'diagram' ? changeDiagram(step, kind, ticket) : changeDraft(step, kind, ticket);
  draft.tickets.set(ticket.id, { ...ticket, ...changed, updatedAt: entry.time, incomplete: ticket.incomplete || (content === null && kind.sealed.length > 0) });
}

// ---- Files ----

export interface SignedFile { readonly hash: string; readonly ticketId: string; readonly envelope: Envelope }

/** The files that belong to an entry, in the order of its changes. Nothing may be missing or additional. */
export function checkFiles(entry: ChainEntry, contents: EntryContents, given: readonly unknown[], author: PublicKeys): SignedFile[] {
  const wanted = entry.changes.flatMap((change, index) => {
    const { file: field, objectType = '' } = KINDS.get(change.kind) ?? {};
    return field === undefined ? [] : [{ change, field, objectType, beside: Object.values(contents[index]?.sealed ?? {})[0] }];
  });
  if (wanted.length !== given.length) throw new E2eError('Files do not match the signed changes');
  return wanted.map(({ change, field, objectType, beside }, index) => {
    const envelope = parseEnvelope(given[index]);
    checkSize(field, envelope);
    const hash = envelopeHash(envelope);
    if (hash !== change.sealed?.[field]) throw new E2eError(`Content of "${field}" was changed`);
    if (!isEnvelopeSigned(envelope, { projectId: entry.projectId, objectType, objectId: change.objectId, field }, author)) throw new E2eError(`Signature of "${field}" is invalid`);
    if (envelope.epoch !== beside?.epoch || envelope.version !== beside.version) throw new E2eError(`"${field}" belongs to another version`);
    return { hash, ticketId: change.parentId as string, envelope };
  });
}

/** Hash of the large content a change names, if it has some. */
export function fileHashOf({ kind, sealed }: ChainChange): string | undefined {
  return sealed?.[KINDS.get(kind)?.file ?? ''];
}

/** Hash → ticket of every file a complete copy of the project has. */
export function filesOf({ tickets }: Pick<BoardState, 'tickets'>): Map<string, string> {
  return new Map([...tickets.values()].flatMap((ticket) => ticket.drafts.flatMap(({ versions }) => versions)
    .flatMap(({ file, screenshots }) => [file, ...screenshots.map((shot) => shot.file)]).map((hash) => [hash, ticket.id] as const)));
}
