import { claimId, ORIGIN, rule, textsOf, ticketOf, type BoardTicket, type Change, type Deletion, type FileRef, type Step, type Text, type Texts } from './board.js';
import type { ChainHead } from './entry.js';

/**
 * HTML drafts, their screenshots and process diagrams of a ticket. Every change of
 * an existing version names the entry that saved it. So a review or an approval is
 * for exactly this content, and nobody deletes a version he has not seen.
 */

/** A saved version. `seq` and `hash` are those of its entry. */
export interface AttachmentVersion extends ChainHead {
  readonly author: string;
  readonly time: number;
  /** `title`, for a process diagram `diagram`, and `origin` if it was taken over. Null where the content is gone. */
  readonly texts: Texts;
}

export interface BoardScreenshot { readonly id: string; readonly author: string; readonly time: number; readonly info: Text; readonly origin: Text; readonly file: FileRef }

export interface DraftVersion extends AttachmentVersion {
  /** The HTML. */
  readonly file: FileRef;
  readonly screenshots: readonly BoardScreenshot[];
  readonly review: { readonly author: string; readonly time: number; readonly text: Text } | null;
  readonly approvedAt: number | null;
}

export interface BoardDraft { readonly id: string; readonly versions: readonly DraftVersion[] }
export interface BoardDiagram { readonly id: string; readonly versions: readonly AttachmentVersion[]; readonly deleted: Deletion | null }

interface Kind {
  readonly texts: readonly string[];
  /** Most bytes of the file, if it has one. */
  readonly file?: number;
}

const KIB = 1024;
const KINDS: ReadonlyMap<string, Kind> = new Map<string, Kind>([
  ['draft.save', { texts: ['title'], file: 512 * KIB }],
  ['draft.screenshot', { texts: ['draft', 'info'], file: 6 * KIB * KIB }],
  ['draft.review', { texts: ['review'] }],
  ['draft.approve', { texts: [] }],
  ['diagram.save', { texts: ['diagram', 'title'] }],
  ['diagram.delete', { texts: [] }],
]);
/** Bytes. What the content must look like is checked where it is shown. `origin` is `ORIGIN`, which is not there yet while the modules load. */
const SIZES: Readonly<Record<string, number>> = { title: KIB, draft: KIB, info: KIB, origin: 128 * KIB, review: 64 * KIB, diagram: 256 * KIB };
export const MAX_SCREENSHOTS = 16;

export const isAttachment = (kind: string): boolean => KINDS.has(kind);

/** Form and size. Returns the texts, null for each if they are gone. */
function checkChange({ change: { kind, content = {}, file }, isTakenOver }: Step): Record<string, Text> {
  const { texts, file: most } = KINDS.get(kind) as Kind;
  const expected = [...texts, ...(isTakenOver ? [ORIGIN] : [])];
  rule((file === undefined) === (most === undefined) && (file === undefined || file.length <= (most as number)), 'invalid', 'A file is missing, too large or not expected');
  if (content === null) return Object.fromEntries(expected.map((field) => [field, null]));
  const given = textsOf(content, expected, 'Unexpected fields for this kind of change');
  for (const field of expected) {
    rule(given[field] !== undefined, 'invalid', 'Unexpected fields for this kind of change');
    rule(Buffer.byteLength(given[field]) <= (SIZES[field] as number), 'invalid', `"${field}" is too large`);
  }
  return given;
}

/** The version a change names. `latest` refuses all others. */
function versionIndex(versions: readonly AttachmentVersion[], { refers }: Change, latest: boolean): number {
  const index = versions.findIndex(({ seq, hash }) => seq === refers?.seq && hash === refers.hash);
  rule(index >= 0, 'outdated', 'This version does not exist');
  rule(!latest || index === versions.length - 1, 'outdated', 'There is a newer version. Read it first');
  return index;
}

const replaced = <T extends { readonly id: string }>(items: readonly T[], item: T): T[] =>
  (items.some(({ id }) => id === item.id) ? items.map((other) => (other.id === item.id ? item : other)) : [...items, item]);

function saved(step: Step, before: readonly AttachmentVersion[]): AttachmentVersion {
  const { seq, hash, time, author } = step.mark;
  if (before.length === 0) claimId(step.draft, step.change.objectId);
  // Otherwise the entry would not say which of the two is meant
  rule(before.at(-1)?.seq !== seq, 'invalid', 'One entry can save one version only');
  return { seq, hash, time, author, texts: checkChange(step) };
}

function changeDiagram(step: Step, ticket: BoardTicket): Partial<BoardTicket> {
  const { change, mark } = step;
  const known = ticket.diagrams.find(({ id }) => id === change.objectId);
  rule(known === undefined ? change.kind === 'diagram.save' : known.deleted === null, 'not_found', 'Diagram not found');
  const diagram = known ?? { id: change.objectId, versions: [], deleted: null };
  if (change.kind === 'diagram.save') return { diagrams: replaced(ticket.diagrams, { ...diagram, versions: [...diagram.versions, saved(step, diagram.versions)] }) };
  checkChange(step);
  versionIndex(diagram.versions, change, true);
  return { diagrams: replaced(ticket.diagrams, { ...diagram, deleted: mark }) };
}

function changeDraft(step: Step, ticket: BoardTicket): Partial<BoardTicket> {
  const { change, mark: { time, author }, isTakenOver } = step;
  const { kind, objectId, file } = change;
  if (kind === 'draft.save') {
    const { id, versions } = ticket.drafts.find((draft) => draft.id === objectId) ?? { id: objectId, versions: [] };
    const version = saved(step, versions);
    return { drafts: replaced(ticket.drafts, { id, versions: [...versions, { ...version, file: file as FileRef, screenshots: [], review: null, approvedAt: null }] }) };
  }
  const isScreenshot = kind === 'draft.screenshot';
  const texts = checkChange(step);
  if (isScreenshot) claimId(step.draft, objectId);
  // Nobody can tell any more which draft it was for
  if (isScreenshot && change.content === null) return {};
  const known = ticket.drafts.find((draft) => draft.id === (isScreenshot ? texts['draft'] : objectId));
  rule(known !== undefined, 'not_found', 'Draft not found');
  // A takeover brings one version, and refers to everything by its id
  const index = isTakenOver ? 0 : versionIndex(known.versions, change, !isScreenshot);
  const update = (changes: Partial<DraftVersion>): Partial<BoardTicket> =>
    ({ drafts: replaced(ticket.drafts, { ...known, versions: known.versions.map((version, position) => (position === index ? { ...version, ...changes } : version)) }) });
  const { screenshots, approvedAt } = known.versions[index] as DraftVersion;
  if (isScreenshot) {
    rule(screenshots.length < MAX_SCREENSHOTS, 'invalid', `At most ${String(MAX_SCREENSHOTS)} screenshots per draft version`);
    return update({ screenshots: [...screenshots, { id: objectId, author, time, info: texts['info'] as Text, origin: texts[ORIGIN] ?? null, file: file as FileRef }] });
  }
  if (kind === 'draft.review') return update({ review: { author, time, text: texts['review'] as Text } });
  rule(approvedAt === null, 'invalid', 'This version is already approved');
  return update({ approvedAt: time });
}

export function applyAttachment(step: Step): void {
  const { draft, change, mark } = step;
  const ticket = ticketOf(step, change.parentId ?? '');
  rule(ticket.deleted === null, 'invalid', 'The ticket is deleted');
  rule(change.content !== undefined || (KINDS.get(change.kind) as Kind).texts.length === 0, 'invalid', 'Unexpected fields for this kind of change');
  const changed = change.kind.startsWith('diagram.') ? changeDiagram(step, ticket) : changeDraft(step, ticket);
  draft.tickets.set(ticket.id, { ...ticket, ...changed, updatedAt: mark.time, incomplete: ticket.incomplete || change.content === null });
}

/** The files of a ticket, in all versions. */
export function filesOf({ drafts }: Pick<BoardTicket, 'drafts'>): FileRef[] {
  return drafts.flatMap(({ versions }) => versions).flatMap(({ file, screenshots }) => [file, ...screenshots.map((shot) => shot.file)]);
}
