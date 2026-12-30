// ---------------------------------------------------------------------------
// Agentboard – GraphQL resolvers
// ---------------------------------------------------------------------------

import type { AgentboardDB } from '../db/database.js';
import type { Comment, Ticket } from '../types.js';
import type { ChainHead } from '../e2e/entry.js';
import { encodeBody, type StoredEntry } from '../e2e/wire.js';
import { pubsub, EVENTS } from './pubsub.js';

interface SubscriptionArgs {
  projectId: string;
}

/** What the connection may do. Asked again for every event. */
export interface GraphqlContext {
  readonly canReadEncrypted?: (projectId: string) => boolean;
  readonly isPerson?: () => boolean;
}

/** `commentsOf`: the local client can have the same ticket id in two projects. */
export function createResolvers(db: AgentboardDB, commentsOf = ({ id }: Pick<Ticket, 'id' | 'projectId'>): Comment[] => db.getCommentsByTicket(id)): Record<string, unknown> {
  return {
    Query: {
      projects: (): ReturnType<typeof db.getAllProjects> => db.getAllProjects(),
      project: (_: unknown, args: { id: string }): ReturnType<typeof db.getProject> => db.getProject(args.id),
      agents: (): ReturnType<typeof db.getAllAgents> => db.getAllAgents(),
    },
    Project: {
      tickets: (parent: { id: string }): Ticket[] => db.getTicketsByProject(parent.id, { per_page: 10000 }).data,
    },
    Ticket: {
      agent: (parent: { agentId: string | null }): ReturnType<typeof db.getAgentById> | null => {
        if (parent.agentId === null) return null;
        return db.getAgentById(parent.agentId) ?? null;
      },
      assignee: (parent: { assigneeId: string | null }): ReturnType<typeof db.getAgentById> | null => {
        if (parent.assigneeId === null) return null;
        return db.getAgentById(parent.assigneeId) ?? null;
      },
      comments: (parent: Pick<Ticket, 'id' | 'projectId'>): Comment[] => commentsOf(parent),
    },
    Comment: {
      agent: (parent: { agentId: string }): ReturnType<typeof db.getAgentById> | null => {
        return db.getAgentById(parent.agentId) ?? null;
      },
    },
    Activity: {
      agent: (parent: { agentId: string | null }): ReturnType<typeof db.getAgentById> | null => {
        if (parent.agentId === null) return null;
        return db.getAgentById(parent.agentId) ?? null;
      },
    },
    Subscription: {
      boardEventAdded: {
        subscribe: (): AsyncIterableIterator<Record<string, unknown>> =>
          pubsub.asyncIterableIterator(EVENTS.BOARD_EVENT_ADDED),
      },
      ticketCreated: {
        subscribe: (_: unknown, args: SubscriptionArgs): AsyncIterableIterator<Record<string, unknown>> =>
          pubsub.asyncIterableIterator(EVENTS.TICKET_CREATED, (payload) => (payload as { projectId: string }).projectId === args.projectId),
      },
      ticketUpdated: {
        subscribe: (_: unknown, args: SubscriptionArgs): AsyncIterableIterator<Record<string, unknown>> =>
          pubsub.asyncIterableIterator(EVENTS.TICKET_UPDATED, (payload) => (payload as { projectId: string }).projectId === args.projectId),
      },
      ticketMoved: {
        subscribe: (_: unknown, args: SubscriptionArgs): AsyncIterableIterator<Record<string, unknown>> =>
          pubsub.asyncIterableIterator(EVENTS.TICKET_MOVED, (payload) => (payload as { projectId: string }).projectId === args.projectId),
      },
      ticketDeleted: {
        subscribe: (_: unknown, args: SubscriptionArgs): AsyncIterableIterator<Record<string, unknown>> =>
          pubsub.asyncIterableIterator(EVENTS.TICKET_DELETED, (payload) => (payload as { projectId: string }).projectId === args.projectId),
      },
      activityAdded: {
        subscribe: (_: unknown, args: SubscriptionArgs): AsyncIterableIterator<Record<string, unknown>> =>
          pubsub.asyncIterableIterator(EVENTS.ACTIVITY_ADDED, (payload) => (payload as { projectId: string }).projectId === args.projectId),
      },
      commentAdded: {
        subscribe: (_: unknown, args: SubscriptionArgs): AsyncIterableIterator<Record<string, unknown>> =>
          pubsub.asyncIterableIterator(EVENTS.COMMENT_ADDED, (payload) => (payload as { projectId: string }).projectId === args.projectId),
      },
      agentChanged: {
        subscribe: (): AsyncIterableIterator<Record<string, unknown>> =>
          pubsub.asyncIterableIterator(EVENTS.AGENT_CHANGED),
      },
      projectChanged: {
        subscribe: (): AsyncIterableIterator<Record<string, unknown>> =>
          pubsub.asyncIterableIterator(EVENTS.PROJECT_CHANGED),
      },
      ticketAccessed: {
        subscribe: (root: unknown, args: SubscriptionArgs): AsyncIterableIterator<Record<string, unknown>> => {
          void root;
          return pubsub.asyncIterableIterator(EVENTS.TICKET_ACCESSED, (payload) => (payload as { projectId: string }).projectId === args.projectId);
        },
      },
      ticketViewed: {
        subscribe: (_: unknown, args: SubscriptionArgs): AsyncIterableIterator<Record<string, unknown>> =>
          pubsub.asyncIterableIterator(EVENTS.TICKET_VIEWED, (payload) => (payload as { projectId: string }).projectId === args.projectId),
      },
      auditAdded: {
        // Names ids and contents of everything, so it is for people only, like GET /api/audit
        subscribe: (_: unknown, _args: unknown, context: GraphqlContext): AsyncIterableIterator<Record<string, unknown>> => {
          const mayRead = (): boolean => context.isPerson?.() === true;
          if (!mayRead()) throw new Error('Only a signed-in person can do this');
          return pubsub.asyncIterableIterator(EVENTS.AUDIT_ADDED, mayRead);
        },
      },
      runtimeStatusChanged: {
        subscribe: (): AsyncIterableIterator<Record<string, unknown>> =>
          pubsub.asyncIterableIterator(EVENTS.RUNTIME_STATUS_CHANGED),
      },
      encryptedEntryAdded: {
        subscribe: (_: unknown, args: SubscriptionArgs, context: GraphqlContext): AsyncIterableIterator<Record<string, unknown>> => {
          const mayRead = (): boolean => context.canReadEncrypted?.(args.projectId) === true;
          if (!mayRead()) throw new Error('Project not found');
          return pubsub.asyncIterableIterator(EVENTS.ENCRYPTED_ENTRY_ADDED, (payload) => payload['projectId'] === args.projectId && mayRead());
        },
        resolve: ({ projectId, head, stored }: { projectId: string; head: ChainHead; stored: StoredEntry | null }) => ({
          projectId, ...head, stored: stored === null ? null : encodeBody(stored).toString('base64'),
        }),
      },
    },
  };
}
