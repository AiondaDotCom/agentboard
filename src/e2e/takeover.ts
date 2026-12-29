import type { EntryContents } from './board.js';
import type { ChainEntry } from './chain.js';
import { closingOf } from './restore.js';
import type { DraftReview, DraftScreenshot } from '../services/html-drafts.js';
import type { ProcessDiagramInput } from '../services/process-diagrams.js';

/**
 * Taking over a readable project into an encrypted one. Whether that is still
 * running, released or rejected follows from the chain of the new project only.
 */
export interface Takeover {
  /** Id of the readable project. */
  readonly source: string;
  readonly status: 'running' | 'released' | 'rejected';
  /** The owner has decided to delete the readable project for good. Stays known if a backup brings it back. */
  readonly sourceDeleted?: true;
  /** A backup was restored while it was running. Members and tickets may have changed since, so it can only be rejected. */
  readonly interrupted?: true;
}

const KINDS = new Set(['project.create', 'members.update', 'takeover.start', 'ticket.create', 'comment.create', 'draft.save', 'draft.screenshot', 'diagram.save', 'ticket.delete', 'takeover.release', 'takeover.reject']);
export const DELETE_SOURCE = 'takeover.delete-source';
const ENDS = new Set(['takeover.release', 'takeover.reject']);

export function isTakeoverEntry({ takeover, changes }: ChainEntry): boolean {
  return takeover === true || changes.some((change) => change.kind.startsWith('takeover.'));
}

/** Who belongs to the project can change at any time, with the assignments that end by it. So can the keys of the owner. */
function isAboutAccess({ changes }: ChainEntry, contents: EntryContents): boolean {
  return changes.some((change) => change.kind === 'members.update') && changes.every((change, index) => {
    if (change.kind === 'members.update' || change.kind === 'owner.change') return true;
    const isUnassignment = change.kind === 'ticket.update' && Object.keys({ ...change.sealed, ...change.plain }).join() === 'assignee';
    // Without its content, the entry was accepted before the ticket was removed for good
    return isUnassignment && (contents[index]?.plain?.['assignee']?.value ?? null) === null;
  });
}

/** Why this entry does not fit the state of the takeover, or null. */
export function takeoverProblem(current: Takeover | null, entry: ChainEntry, contents: EntryContents): string | null {
  const isRunning = current?.status === 'running';
  if (closingOf(entry) !== undefined) return null;
  if (!isTakeoverEntry(entry)) {
    return !isRunning || isAboutAccess(entry, contents) ? null : 'This project is still being taken over. Nothing can be changed until the owner releases it';
  }
  if (entry.takeover !== true) return 'An entry of a takeover must be marked as one';
  if (entry.changes.some((change) => change.kind === 'takeover.start') !== (entry.seq === 1)) return 'A takeover starts together with the new project';
  if (entry.changes.some((change) => change.kind === DELETE_SOURCE)) {
    if (entry.changes.length > 1) return 'Deleting the readable project is an entry of its own';
    if (current?.status !== 'released') return 'The readable project can only be deleted after the release';
    return current.sourceDeleted === true ? 'The readable project was already deleted' : null;
  }
  if (!isRunning && entry.seq !== 1) return 'No takeover is running in this project';
  if (current?.interrupted === true && entry.changes.some((change) => change.kind !== 'takeover.reject')) return 'A backup was restored during this takeover. It can only be rejected and started again';
  if (!entry.changes.every((change) => KINDS.has(change.kind))) return 'This change does not belong to a takeover';
  return entry.changes.length > 1 && entry.changes.some((change) => ENDS.has(change.kind)) ? 'Releasing or rejecting a takeover is an entry of its own' : null;
}

/** The current state of a readable project, as the owner reads it for the takeover. */
export interface TakeoverSource {
  readonly project: { readonly id: string; readonly name: string; readonly description: string; readonly columns: readonly { readonly id: string; readonly title: string; readonly instruction?: string }[] };
  readonly agents: readonly { readonly id: string; readonly name: string }[];
  /** The encrypted project that takes this one over, if there is one. */
  readonly takenOverBy: string | null;
  readonly tickets: readonly SourceTicket[];
}
/** The latest version. HTML and images are read one by one, because they are large. */
export interface SourceDraft {
  readonly id: string;
  readonly version: number;
  readonly title: string;
  readonly agentId: string;
  readonly createdAt: string;
  readonly review: DraftReview | null;
  readonly approvedAt: string | null;
  readonly screenshots: readonly DraftScreenshot[];
}
/** The latest version, with its short ids (S1, F1). */
export interface SourceDiagram extends ProcessDiagramInput { readonly id: string; readonly version: number; readonly title: string; readonly agentId: string; readonly createdAt: string }
export interface SourceComment { readonly id: string; readonly agentId: string; readonly body: string; readonly createdAt: string }
/** One change of a field, with the values as text. */
export interface SourceRevision { readonly agentId: string | null; readonly field: string; readonly oldValue: string; readonly newValue: string; readonly createdAt: string }
export interface SourceTicket {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly blockedReason: string | null;
  readonly column: string;
  readonly priority: string;
  readonly workType: string | null;
  readonly group: string | null;
  readonly assigneeId: string | null;
  readonly agentId: string | null;
  readonly dependsOn: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly revisions: readonly SourceRevision[];
  readonly comments: readonly SourceComment[];
  readonly drafts: readonly SourceDraft[];
  readonly diagrams: readonly SourceDiagram[];
  readonly deletion: SourceDeletion | null;
}
/** With the dependencies that ended together with the ticket, in both directions. */
export interface SourceDeletion { readonly time: string; readonly agentId: string | null; readonly dependsOn: readonly string[]; readonly neededBy: readonly string[] }
