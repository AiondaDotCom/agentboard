import type { Agent, Ticket } from '../../src/types.js';
import { CONFLICT } from './expected.js';
import type { Tool } from './mcp.js';
import { isWrite, type Operation } from './plain-operations.js';
import { PlainProjects } from './plain.js';
import type { Workspace } from './project.js';
import { resultOf, told } from './repeated.js';

type Tools = Record<string, Tool>;

const READABLE = 'In projects with `encrypted: false` the server and every agent on it can read this.';

/** Whose version the server checks together with the change. For everything else, checking here first would only look safe. */
const VERSIONED: readonly string[] = ['save_html_draft', 'save_process_diagram', 'delete_process_diagram'];

/** Name the draft version they are about by its number only. */
const SEEN: readonly string[] = ['add_draft_screenshot', 'review_html_draft'];

/** The arguments the server knows, checked with the schema of the tool. */
export function plainOperation(op: string, tool: Tool, args: Operation['args']): Operation {
  const checked = tool.check(args);
  if (checked['expected_version'] !== undefined && SEEN.includes(op)) throw new Error('This project has no encryption, so expected_version cannot be checked here. Nothing was changed. Leave it out: `version` names the draft version');
  if (checked['expected_version'] !== undefined && !VERSIONED.includes(op)) throw new Error('Projects without encryption and their tickets have no version, so expected_version cannot be checked. Nothing was changed. Leave it out: the last write wins there');
  if (typeof checked['expected_version'] === 'string') throw new Error('This project has no encryption, so expected_version is the whole number `version` of what you have read. Nothing was changed');
  if (op === 'delete_process_diagram' && checked['expected_version'] === undefined) throw new Error(`${CONFLICT}expected_version is missing. Nothing was removed. Read the diagram with list_process_diagrams and name its newest version`);
  return { op, args: Object.fromEntries(Object.entries(checked).filter(([name]) => name !== 'encrypted')) };
}

/** Lets the tools work with projects without encryption as well. The id of the project decides. */
export function withPlainProjects(workspace: Workspace, encrypted: Tools): { tools: Tools; plain: PlainProjects | undefined } {
  // The owner has the board of the server for them, and no agent to sign in with
  if (workspace.identity.role !== 'agent') return { tools: encrypted, plain: undefined };
  const { directory } = workspace;
  const plain = new PlainProjects(workspace);
  const run = async (op: string, args: Operation['args']): Promise<unknown> => {
    const [outcome] = await plain.run([plainOperation(op, encrypted[op] as Tool, args)]);
    if (outcome?.ok !== true) throw new Error(outcome?.error);
    return resultOf({ ...outcome, result: plainResult(op, outcome.result) });
  };
  const own = (name: string): Tool => encrypted[name] as Tool;

  const tools: Tools = Object.fromEntries(Object.entries(encrypted).map(([op, tool]) => [op, {
    ...tool,
    description: isWrite(op) && op !== 'whoami' ? `${tool.description}. ${READABLE}`.replace('..', '.') : tool.description,
    run: async (args): Promise<unknown> => (await plain.has(String(args['project_id'])) ? run(op, args) : tool.run(args)),
  } satisfies Tool]));

  tools['whoami'] = own('whoami');
  tools['create_project'] = {
    ...own('create_project'),
    description: 'Create a project. Only the owner can create encrypted ones. With `encrypted: false` you create one whose whole content the server and every agent on it can read. Ask the person first, unless they already want that.',
    run: async (args): Promise<unknown> => {
      if (args['encrypted'] === false) return run('create_project', args);
      return own('create_project').run(args).catch((error: unknown) => { throw new Error(`${(error as Error).message}. Pass "encrypted": false only if the server may read everything in it`, { cause: error }); });
    },
  };
  tools['list_projects'] = {
    ...own('list_projects'),
    description: 'List all projects. `encrypted: true`: only the members can read them. `encrypted: false`: the server and every agent on it can read everything in them; `writable` says whether a person has allowed writing there.',
    run: async (args): Promise<unknown> => {
      const known = await own('list_projects').run(args) as object[];
      const problem = await directory.load().then(() => undefined, (error: unknown) => told(error));
      return [...known, ...(await plain.list()).map((project) => {
        if (directory.isEncrypted(project.id)) return { id: project.id, error: directory.reason(project.id) };
        const reason = project.takenOver === undefined ? problem ?? directory.reason(project.id) : 'This project was taken over into an encrypted one and can no longer be changed';
        const { id, name, description, columns, createdAt, takenOver } = project;
        return { id, name, description, columns: Array.isArray(columns) ? columns.map(({ id: column, title }) => ({ id: column, title })) : columns, createdAt, ...(takenOver === undefined ? {} : { takenOver }), encrypted: false, writable: reason === undefined, ...(reason === undefined ? {} : { reason }) };
      })];
    },
  };
  tools['list_agents'] = {
    ...own('list_agents'),
    description: 'List the agents. Those with `verified: false` are only named by the server and belong to no encrypted project of yours.',
    run: async (args): Promise<unknown> => {
      const members = await own('list_agents').run(args) as { id: string }[];
      const others = (await run('list_agents', {}) as Agent[]).filter(({ id }) => !members.some((member) => member.id === id));
      return [...members, ...others.map(({ id, name }) => ({ id, name, verified: false }))];
    },
  };
  return { tools, plain };
}

/** The same shape as from an encrypted project. */
export function plainResult(op: string, result: unknown): unknown {
  const shown = withoutDescriptions(op, result);
  return Array.isArray(shown) ? shown.map(marked) : marked(shown);
}

function withoutDescriptions(op: string, result: unknown): unknown {
  if (op === 'list_tickets') {
    const page = result as { data: Ticket[] };
    return { ...page, data: page.data.map(({ description: _description, ...rest }) => rest) };
  }
  return result;
}

/** Everything of it is the word of the server, so it says so everywhere. */
const marked = (value: unknown): unknown => (typeof value === 'object' && value !== null ? { ...value, encrypted: false } : { encrypted: false, result: value });
