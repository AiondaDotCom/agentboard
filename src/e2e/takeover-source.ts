import type { DraftReview, DraftScreenshot } from '../services/html-drafts.js';
import type { ProcessDiagramInput } from '../services/process-diagrams.js';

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
