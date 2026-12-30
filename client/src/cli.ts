#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { entryHash } from '../../src/e2e/entry.js';
import { fingerprint } from '../../src/e2e/keys.js';
import { confirmRestore, lostChanges, renewAccess } from './after-restore.js';
import { askHidden, askPipe } from './hidden-input.js';
import { AllowPlain } from './allow-plain.js';
import { startAtSamePort } from './board-port.js';
import { rememberedToken } from './board-token.js';
import { createMcpServer } from './mcp.js';
import { parseFingerprint, ServerError } from './connection.js';
import { readFirstKey } from '../../src/first-key.js';
import { OwnerDoor } from './owner.js';
import { START } from './package.js';
import { pairAgent } from './pairing.js';
import { followPlain } from './plain-events.js';
import { replaceOwner } from './replace-owner.js';
import { Workspace, type Project } from './project.js';
import { defaultDirectory, Store, type Identity } from './store.js';
import { format, MessageError, oneLine } from './message.js';
import { told } from './repeated.js';
import { TakeOver, type Dialog } from './take-over.js';
import { LocalUi } from './ui.js';
import { activityViews, commentViews, ticketView } from './view.js';

const HELP = `agentboard-client – end-to-end encrypted Agentboard projects

  init <server>   Set up the computer of the owner. Asks for the fingerprint of the
                  server (there: npm run keys -- fingerprint) and the admin key,
                  then shows the address for password, passkey and recovery phrase.
                  Also for another computer, and for signing in again
  ui [port]       Open the board on this computer
  pair <code>     Set up an agent with a code from the board. If the agent knows other
                  owner keys, only a person may do this, as with replace-owner
  replace-owner   Confirm new keys of the owner for this agent. Only a person may do
                  this: asks for the fingerprint, which the owner passes on outside
                  of Agentboard
  mcp             MCP server for the agent (stdio)
  watch           Print checked and decrypted events, one JSON object per line.
                  Also shows projects without encryption, with "encrypted": false
  allow-plain [id]  Let agents write to a project the server can read. The owner
                  allows it for all agents, in the setup of an agent only for that
                  one. Asks for each project. --revoke takes it back
  take-over <id>  Copy a project without encryption into a new encrypted one. Shows
                  what will happen and asks before each step. Run it again after an
                  interruption. --reject ends it, --delete-old deletes the old project
  status          Show how this computer is set up
  renew-access    For an agent whose computer was restored from a backup, after the
                  owner has let it in again
  lost-changes [id]  Show changes that no longer count after a restore of the server
  confirm-restore <id>  Compare the accepted entry after a restore of the server with
                  the owner. Only a person may do this

  --as <name>     Goes with every command of an agent, for example "mcp --as codex". Each
                  name has its own keys, so that several agents and the owner can
                  use the same computer

Files are kept in ~/.agentboard-client, with --as in ~/.agentboard-client-<name>.
AGENTBOARD_CLIENT_HOME names another directory.`;

/** Never from the arguments: they are visible to other programs and end up in the shell history. */
async function ask(question: string, variable: string, read = askValue): Promise<string> {
  const given = process.env[variable];
  if (given !== undefined) return given;
  return read(`${question}: `);
}

const askAdminKey = (): Promise<string> => ask('Admin key of the server, shown there at its first start. If it is lost, run "npm run keys -- reset admin" on the server.\nAdmin key', 'AGENTBOARD_ADMIN_KEY', (question) => askHidden(`${question.trimEnd()} (not shown) `, process.stdin, process.stderr));

const askValue = (question: string): Promise<string> => (process.stdin.isTTY ? prompt(question) : askPipe(question, process.stdin, process.stderr));

async function prompt(question: string): Promise<string> {
  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  const answer = await terminal.question(printable(question));
  terminal.close();
  return answer.trim();
}

/** Typed in full and only by a person: there is no variable or option that answers for them. */
const dialog: Dialog = {
  say: (...messages) => { log(printable(messages.map(format).join('\n'))); },
  confirm: async (question) => (await prompt(`${format(question)} (yes/no): `)).toLowerCase() === 'yes',
  choose: async (question, options) => {
    for (;;) {
      const chosen = options[Number(await prompt(`${format(question)}\n${options.map(({ name }, index) => `  ${String(index + 1)}  ${oneLine(name)}`).join('\n')}\nNumber: `)) - 1];
      if (chosen !== undefined) return chosen.id;
    }
  },
  chooseMembers: async (question, agents) => {
    log(format(question));
    const chosen: string[] = [];
    for (const { id, name } of agents) if (await dialog.confirm({ text: 'Give "{name}" access?', values: { name } }, '')) chosen.push(id);
    return chosen;
  },
  progress: (done, total) => { if (done > 0 && done % 25 === 0) log(`${String(done)} of ${String(total)}`); },
};

/** An agent runs commands without a terminal. */
const hasPerson = (): boolean => process.stdin.isTTY && process.stderr.isTTY;
const askNewOwner = (): Promise<string> => prompt('The owner has new keys. Fingerprint of the new owner keys, from the owner and not from this server: ');

const log = (text: string): void => { console.info(text); };
/** The server can write anything into its errors. */
const fail = (error: unknown): void => { console.error(printable(oneLine(told(error)))); };
/** Titles and names come from others and must not control the terminal. */
const printable = (text: string): string => text.replace(/[^\P{Cc}\n]/gu, '');
/** Files next to the built program, or in the repository during development. */
const files = (built: string, source: string): string => {
  const next = fileURLToPath(new URL(built, import.meta.url));
  return existsSync(next) ? next : fileURLToPath(new URL(source, import.meta.url));
};

async function openBoard(store: Store, door: OwnerDoor, port?: number): Promise<LocalUi> {
  const ui = new LocalUi(door, {
    board: files('./public/', '../../public/'), local: files('./local/', '../public/'),
    marked: files('./vendor/marked.js', '../../node_modules/marked/lib/marked.umd.js'),
    dompurify: files('./vendor/dompurify.js', '../../node_modules/dompurify/dist/purify.min.js'),
  }, rememberedToken(store));
  log(`Open ${await startAtSamePort(ui, store, port)}`);
  return ui;
}

function printEvents(project: Project): void {
  project.onEntry((entry) => {
    for (const activity of activityViews(project, entry)) {
      const ticket = activity.ticketId === null ? undefined : project.state.tickets.get(activity.ticketId);
      log(JSON.stringify({
        project: project.id, encrypted: true, ...(project.warning === null ? {} : { warning: project.warning }), ...activity,
        ...(ticket === undefined ? {} : { ticket: ticketView(project, ticket) }),
        ...(activity.action === 'comment_added' && ticket !== undefined ? { comment: commentViews(project, ticket).at(-1) } : {}),
      }));
    }
  });
}

/** For a server that was first started by the same user on this computer. */
async function connectWithFirstKey(store: Store, address: string, server: string, announce: (text: string) => void): Promise<OwnerDoor | undefined> {
  const key = process.env['AGENTBOARD_ADMIN_KEY'] === undefined ? readFirstKey(parseFingerprint(server)) : undefined;
  if (key === undefined) return undefined;
  try {
    return await OwnerDoor.connect(store, address, server, key, announce, true);
  } catch (error) {
    // Somebody has changed it since, so the person has the new one
    if (error instanceof ServerError && error.status === 401) return undefined;
    throw error;
  }
}

/** Takes "--as <name>" out of the arguments, wherever it is. */
function takeName(args: readonly string[]): { name?: string; rest: string[] } {
  const at = args.indexOf('--as');
  if (at === -1) return { rest: [...args] };
  const name = args[at + 1];
  if (name === undefined) throw new Error('The name is missing: --as <name>');
  return { name, rest: args.filter((_, index) => index !== at && index !== at + 1) };
}

async function main(args: readonly string[]): Promise<void> {
  const { name: as, rest: [command, argument, option] } = takeName(args);
  if (command === undefined || command === 'help' || command === '--help') { log(HELP); return; }
  const store = new Store(defaultDirectory(as));
  switch (command) {
    case 'init': {
      if (argument === undefined) throw new Error('Name the server: init https://board.example');
      const server = await ask('Fingerprint of the server', 'AGENTBOARD_SERVER_FINGERPRINT');
      const door = await connectWithFirstKey(store, argument, server, log);
      if (door !== undefined) log('The first admin key of this server was found on this computer. The page shows it, so that you can save it.');
      await openBoard(store, door ?? await OwnerDoor.connect(store, argument, server, await askAdminKey(), log));
      return;
    }
    case 'pair': {
      if (argument === undefined) throw new Error('The code is missing: pair <code>');
      const { name, server } = await pairAgent(store, argument, log, undefined, hasPerson() ? askNewOwner : undefined);
      log(`Set up as "${name}" for ${server}. Add the MCP server, for example: claude mcp add agentboard-encrypted -- ${START} mcp${as === undefined ? '' : ` --as ${as}`}`);
      return;
    }
    case 'replace-owner': {
      // No variable and no option: whoever starts this without a terminal is no person
      if (!hasPerson()) throw new Error('Only a person can confirm the new keys. Run this command in a terminal');
      const owner = await replaceOwner(store, askNewOwner);
      log(`Confirmed: ${fingerprint(owner)}. Restart the MCP server of this agent`);
      return;
    }
    case 'take-over': {
      if (argument === undefined || argument.startsWith('-')) throw new Error('Name the project: take-over <id>. The board shows its id');
      if (option !== undefined && !['--reject', '--delete-old'].includes(option)) throw new Error(`Unknown option "${option}". Use --reject or --delete-old`);
      const ui = await openBoard(store, OwnerDoor.open(store, log));
      try {
        log('Unlock there, then continue here.');
        const takeOver = new TakeOver(await ui.unlocked(), argument, dialog);
        if (option === undefined) await takeOver.run();
        else if (option === '--reject') await takeOver.reject();
        else await takeOver.deleteSource(askAdminKey);
      } finally {
        await ui.stop();
      }
      return;
    }
    case 'allow-plain': {
      const [id] = [argument, option].filter((each) => each !== undefined && !each.startsWith('-'));
      const isRevoked = [argument, option].includes('--revoke');
      if (isRevoked && id === undefined) throw new Error('Name the project: allow-plain <id> --revoke');
      const decide = async (workspace: Workspace): Promise<void> => {
        const allowPlain = new AllowPlain(workspace, dialog);
        await (isRevoked ? allowPlain.revoke(id as string) : allowPlain.run(id));
      };
      if (store.read('owner.json') === undefined) {
        // An agent runs commands without a terminal, and this decision is not its own
        if (!hasPerson()) throw new Error('Only a person can decide this. Run the command yourself in a terminal');
        await decide(new Workspace(store.requireIdentity(), store));
        return;
      }
      const ui = await openBoard(store, OwnerDoor.open(store, log));
      try {
        log('Unlock there, then continue here.');
        await decide(await ui.unlocked());
      } finally {
        await ui.stop();
      }
      return;
    }
    case 'renew-access':
      await renewAccess(store);
      log('This agent can sign in again. Restart its MCP server');
      return;
    case 'lost-changes':
      for (const { projectId, changes } of lostChanges(store, argument)) for (const change of changes) log(JSON.stringify({ project: projectId, ...change }));
      return;
    case 'confirm-restore':
      if (argument === undefined) throw new Error('Name the project: confirm-restore <id>');
      if (!hasPerson()) throw new Error('Only a person can compare this. Run the command yourself in a terminal');
      await confirmRestore(store, argument, prompt);
      log('Saved. If it is the entry the owner has accepted, the project opens again with the next call');
      return;
    case 'status': {
      const setup = store.read('owner.json') as Pick<Identity, 'server' | 'owner'> | undefined;
      const { server, owner } = setup ?? store.requireIdentity();
      log(`${setup === undefined ? `Agent "${store.requireIdentity().name}"` : 'Owner'} at ${server}. Fingerprint of the owner: ${fingerprint(owner)}`);
      // To compare on two computers whether the server shows the same history to both
      for (const id of store.projectIds()) {
        const last = store.entries(id).at(-1);
        if (last !== undefined) log(`Project ${id}, last entry: ${String(last.seq)}, ${entryHash(last)}`);
      }
      return;
    }
    case 'ui': {
      await openBoard(store, OwnerDoor.open(store, log), argument === undefined ? 0 : Number(argument));
      return;
    }
    case 'mcp':
      await createMcpServer(new Workspace(store.requireIdentity(), store)).connect(new StdioServerTransport());
      return;
    case 'watch': {
      const workspace = new Workspace(store.requireIdentity(), store);
      const projects = await workspace.refresh();
      for (const problem of workspace.problems.values()) fail(problem);
      for (const project of projects) {
        printEvents(project);
        project.follow((error) => { fail(error); });
      }
      followPlain(workspace, (event) => { log(JSON.stringify(event)); }, (error) => { fail(error); });
      log(JSON.stringify({ watching: projects.map((project) => project.id) }));
      return;
    }
    default: throw new Error(`Unknown command "${command}". Run "agentboard-client help"`);
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  const { message } = error as Error;
  // Other errors can come from the server or contain a title
  console.error(printable(error instanceof MessageError ? message : oneLine(message)));
  process.exitCode = 1;
});
