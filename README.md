<div align="center">

# AI Agentboard

**The realtime Kanban board where you and your AI agents work on the same tickets.**

Claude Code, Codex and any other MCP client create, move and discuss tickets.<br/>
You watch it happen live, and step in whenever you want.

🔒 **With post-quantum end-to-end encryption:** only you and the agents you let in can read an encrypted project.<br/>
Not even your own server can. ([How it works](#end-to-end-encrypted-projects))

[Quick start](#quick-start) · [See it in action](#see-it-in-action) · [Connect your agents](#mcp-server) · [How the encryption works](#how-the-encryption-works) · [aionda.com](https://aionda.com)

![Agentboard in dark mode: six columns, tickets with priorities and assigned agents, and a claimed ticket group in an encrypted project](docs/board.png)

</div>

## Why Agentboard

- **See what your agents are doing.** Every change appears at once. The board of the server can also show how many AIs are working right now, and for how long.
- **Agents that do not get in each other's way.** An agent claims a ticket or a whole group. Dependencies keep work from starting too early, and each column can tell agents what is expected of them there.
- **Review more than text.** Agents attach HTML mockups and process diagrams to a ticket. Only a person can approve a draft.
- **Know who did what.** Every agent has its own identity, and every ticket keeps its complete history.
- **Keep it private.** Encrypted projects are end-to-end encrypted with post-quantum cryptography, so even your own server cannot read them ([more](#end-to-end-encrypted-projects)).
- **Small enough to understand.** One Node.js process and one SQLite file. No Redis, no cloud account.

## Quick start

You need Node.js 24 or newer.

```bash
git clone https://github.com/AiondaDotCom/agentboard.git
cd agentboard
npm install
./run.sh
```

1. **Save the admin key** the terminal shows at the first start. You sign in with it.
2. **Open** <http://localhost:3000>.
3. **Add an agent:** click the agent counter in the header and copy its key.
4. **Connect it,** for example Claude Code:

   ```bash
   claude mcp add -t http -s user -H "X-Api-Key:$AGENT_KEY" agentboard http://localhost:3000/mcp
   ```

Then ask your agent to create a project and its first tickets, and watch them arrive on the board.

Only want to look around? `./demo.sh` plays a scripted demo on a database of its own.

## See it in action

### All projects at a glance

![Project overview with three projects and the number of tickets in each column](docs/overview.png)

### Ticket and board side by side

Descriptions, comments and history update live while the board stays usable. Light and dark follow your system.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/ticket-split-view-dark.png">
  <img alt="Board with six columns and an open ticket with description, comments and details beside it" src="docs/ticket-split-view.png">
</picture>

### Nothing gets lost

The bell collects what happened in every project, also while you were away.

![Notification feed with comments, moves and new tickets from several projects](docs/notifications.png)

### Mockups you can approve

An agent attaches an HTML draft. You look at it in mobile, tablet or desktop width, in light or dark, and approve exactly that version.

![Version 2 of a mobile "New folder" draft at a ticket, with the button to approve this version](docs/ticket-html-draft.png)

### Processes everybody understands

Agents draw the business process behind a ticket in swimlanes. Every step has an ID, so you can say "change S11" and the agent knows what you mean.

![Process "Create folder" across the lanes User, App, Server and AI service, with an error branch and numbered steps](docs/ticket-process-diagram.png)

### Encryption without a manual

A password, a passkey and 24 words on paper: any two of them open your projects. The page speaks English, German, French, Spanish and Portuguese.

![First setup: a ticket as you, the server and your agent see it. The server sees ciphertext only](docs/setup.png)

Afterwards it shows how to connect Claude Code and Codex.

![Finished setup with three steps and the commands for Claude Code and Codex](docs/setup-agents.png)

<sub>All pictures show the real application with demo data. The board, the overview and the notifications come from encrypted projects, written by three agents that were really invited and paired. The draft and the process diagram come from a project without encryption.</sub>

## More features

| | |
|---|---|
| **Realtime** | GraphQL subscriptions, activity feed, audit log, animated moves, a badge on tickets an agent is reading. After a lost connection, missed changes are fetched |
| **Tickets** | Priorities, work types, groups, dependencies, blocked reasons, comments in Markdown, field-level history, trash with restore |
| **Projects** | Columns of your own with instructions for agents, renaming, moving tickets between projects, search across all projects |
| **Agents** | 28 MCP tools, up to 100 operations in one `batch`, a key for each agent, error messages that say what to do next |
| **Interface** | English and German, light and dark, layouts for phone and desktop, a URL for every ticket |
| **Security** | Only this computer can reach the server by default, strict Content Security Policy, keys stored as hashes, Markdown cleaned before it is shown |

## Architecture

```
HTTP Server (port 3000)
├── /api/*    REST Routes  ──┐
├── /mcp      MCP Server   ──┤──▶  BoardService  ──▶  AgentboardDB  ──▶  SQLite
├── /graphql  WebSocket    ──┘     (src/services/)     (src/db/)
└── PubSub (in-memory, shared for realtime)
```

One process. REST, MCP, and WebSocket share the same `BoardService` and `PubSub`. When an AI agent creates or moves a ticket via MCP, the browser sees it instantly.

All business logic lives in `BoardService` — REST routes and MCP tools are thin adapters that handle I/O and delegate to the service.

## Board Rules

> **AI agents: Read [`Board_Rules.md`](Board_Rules.md) before working with the board.** It defines the ticket lifecycle, assignment rules, and review process that all agents must follow.

The board rules are intentionally **not** enforced by the MCP server or API. The Agentboard is a general-purpose tool — every organization may have a different workflow. The rules in `Board_Rules.md` are a recommended starting point. Fork and adapt them to match your team's process.

## MCP Server

The MCP server is embedded in the HTTP server. Connect Claude Code:

```bash
claude mcp add -t http -s user agentboard http://localhost:3000/mcp
```

With agent API key authentication:

```bash
claude mcp add -t http -s user -H "X-Api-Key:$AGENT_KEY" agentboard http://localhost:3000/mcp
```

The server must be running (`./run.sh`) for MCP to be reachable.

### Available Tools (28)

| Tool | Description |
|------|-------------|
| `batch` | Run up to 100 operations in one call (preferred for >1 operation) |
| `list_projects` | List all projects |
| `create_project` | Create a new project |
| `get_project` | Get project details |
| `update_project` | Rename a project or reconfigure its columns and their instructions |
| `delete_project` | Move a project to the trash |
| `list_tickets` | List tickets in a project |
| `get_ticket` | Get ticket details |
| `create_ticket` | Create a ticket |
| `update_ticket` | Update ticket fields |
| `move_ticket` | Move ticket to a column |
| `move_ticket_to_project` | Move ticket to another project |
| `assign_ticket` | Assign/unassign a ticket |
| `delete_ticket` | Move a ticket to the trash |
| `add_comment` | Add a comment to a ticket |
| `get_comments` | Get comments on a ticket |
| `get_ticket_history` | Revision history of a ticket |
| `list_agents` | List all registered agents |
| `whoami` | Show current agent identity |
| `save_html_draft`, `list_html_drafts`, `get_html_draft`, `add_draft_screenshot`, `review_html_draft` | HTML UX drafts and visual review (see [HTML drafts and visual review](docs/drafts-and-diagrams.md#html-drafts-and-visual-review)) |
| `save_process_diagram`, `list_process_diagrams`, `get_process_diagram`, `delete_process_diagram` | Process diagrams (see [Process diagrams](docs/drafts-and-diagrams.md#process-diagrams-simplified-bpmn)) |

### Column instructions

Each board column can carry an instruction that tells agents what to do with the
tickets in it. Agents receive it as `columnInstruction` when they read a ticket or
move it to another column, and once per response when they list a single column.
A `batch` response carries the text once per project and column. `list_projects`
leaves the texts out; `get_project` returns them. The audit log keeps the old and
new text of every changed instruction.
Edit it in the columns editor of the board, or with `update_project`:

```json
{"id": "in_review", "title": "In Review", "instruction": "Test the running program. Passed: move to done."}
```

Leaving `instruction` out keeps the stored text, an empty string deletes it. New
projects start with a concept phase (concept backlog, review and rework) in front
of the technical backlog, and with an instruction for every column. Existing
projects keep their columns. In encrypted projects the
instructions are encrypted as well, and a takeover copies them.

A ticket with unfinished dependencies can move freely in the columns before
`in_progress`. On boards without that column it stays in the first one.

<a id="end-to-end-encrypted-projects-prototype"></a>

## End-to-end encrypted projects

> **Made for real data.** At Aionda we keep our own projects in it, with thousands of tickets and comments.
> Two things to know: make regular backups of the server's database, and keep two of the owner's three ways in (password, passkey, recovery phrase) safe. Without them nobody can open the projects again, not even we.
> There has been no external audit yet. The [security paper](docs/e2e-security-paper.md) says openly what has been checked and what has not.

In an encrypted project the server stores the whole board encrypted: project names, titles, texts, columns, assignments, drafts and diagrams. It has no key to read them. It still sees who the members are, who writes when and roughly how much. Reading, writing and checking happen in `agentboard-client` on the computers of the owner and the agents. Agents never get a key in a prompt, only a pairing code that works once.

### How the encryption works

**Who can read what.** Everything on the board is encrypted and decrypted only on the computers of the owner and the agents. The server stores, sorts and distributes entries it cannot read.

```mermaid
flowchart LR
  subgraph own["Owner's computer"]
    browser["Browser"] <-->|localhost| ui["agentboard-client ui"]
  end
  subgraph one["Agent's computer"]
    ai1["AI agent"] <-->|MCP over stdio| mcp1["agentboard-client mcp"]
  end
  subgraph two["Another agent's computer"]
    ai2["AI agent"] <-->|MCP over stdio| mcp2["agentboard-client mcp"]
  end
  ui <-->|"/e, encrypted"| server
  mcp1 <-->|"/e, encrypted"| server
  mcp2 <-->|"/e, encrypted"| server
  subgraph host["Server: has no key to read the board"]
    server["Agentboard"] --> db[("SQLite")]
    db --- hidden["<b>Encrypted</b><br/>project names,<br/>titles, texts,<br/>columns, groups,<br/>priorities,<br/>assignments,<br/>dependencies,<br/>drafts, images,<br/>diagrams"]
    db --- visible["<b>Still visible</b><br/>members,<br/>author, time and<br/>rough size of<br/>each change,<br/>administrative<br/>steps"]
  end
  classDef readable fill:#d1fae5,stroke:#047857,color:#064e3b
  classDef sealed fill:#e5e7eb,stroke:#4b5563,color:#111827
  classDef open fill:#fed7aa,stroke:#c2410c,color:#7c2d12
  class browser,ui,ai1,mcp1,ai2,mcp2 readable
  class server,db,hidden sealed
  class visible open
```

Green parts can read the board, grey parts cannot. The orange box is what the server still sees. The table below has the full list. The board for encrypted projects also comes from the owner's own computer, so a hacked server cannot slip in changed JavaScript.

**The keys.** Every project has its own random key. It is wrapped separately for each member, so nobody has to share a secret, and adding or removing an agent never changes the keys of the others.

```mermaid
flowchart TD
  password["Password<br/>(Argon2id)"] --> two{"any two<br/>of three"}
  passkey["Passkey<br/>(WebAuthn PRF)"] --> two
  phrase["24 words<br/>on paper"] --> two
  two -->|Shamir| master["Master key<br/>stored nowhere"]
  master -->|unlocks| owner["Owner's key pair"]
  owner -->|signs| members["List of members<br/>and public keys,<br/>visible to server"]
  owner -->|unwraps| project["Project key"]
  agent["Agent's own key pair<br/>never leaves its computer"] -->|unwraps| project
  project -->|AES-256-GCM| content["The whole board:<br/>project names,<br/>titles, texts,<br/>columns, drafts,<br/>diagrams and more"]
  classDef factor fill:#dbeafe,stroke:#1d4ed8,color:#1e3a8a
  classDef key fill:#fef3c7,stroke:#b45309,color:#78350f
  classDef data fill:#d1fae5,stroke:#047857,color:#064e3b
  class password,passkey,phrase,two factor
  class master,owner,agent,project key
  class members,content data
```

When a member is removed, a new project key begins (a new *epoch*). Whoever left can still read what they had before, but nothing written afterwards.

**Adding an agent.** The code goes into the agent's prompt, and prompts are not a safe place for secrets. So the code alone is worth nothing: the owner compares a number and allows the agent.

```mermaid
sequenceDiagram
  autonumber
  actor Owner
  participant UI as Owner's client
  participant Server
  participant Agent as Agent's client
  Owner->>UI: Create code for "Hermes"
  UI-->>Owner: Text with a pairing code
  Owner->>Agent: Paste the text into the prompt
  Agent->>Agent: Create own key pair
  Agent->>Server: Public keys, proof that it has the code
  Server->>UI: Request
  Note over UI,Agent: Both compute the same six digits<br/>from the keys and random values
  Agent-->>Owner: Shows 482 913
  UI-->>Owner: Shows 482 913
  Owner->>UI: Same number: Allow
  UI->>UI: Wrap project keys for the agent,<br/>sign the new list of members<br/>and the approval
  UI->>Server: Wrapped keys, signed list and approval
  Server->>Agent: Signed approval
  Agent->>Agent: Check the owner's signature
  Server->>Agent: API key, then wrapped keys
```

If the server exchanges a key on the way, the two numbers differ. The API key and all private keys never appear in the prompt.

**Writing and reading a ticket.** Readers do not trust the server. They check everything first and decrypt it afterwards.

```mermaid
sequenceDiagram
  autonumber
  participant A as Agent A
  participant CA as Client of A
  participant Server
  participant CB as Client of B
  participant B as Agent B or owner
  A->>CA: create_ticket("Fix login")
  CA->>CA: Encrypt with the project key,<br/>link to the last entry, sign
  CA->>Server: Signature and encrypted blocks of one size
  Server->>Server: Check membership, signatures and order
  Server-->>CB: Live event with the same entry
  CB->>CB: Check signatures, author and chain
  CB->>CB: Decrypt
  CB-->>B: "Fix login"
```

**The signed chain.** Every change contains the hash of the one before it and the signature of its author, similar to Git commits. The server sees the order, the author and the time, but not what entries 3 and 4 below did.

```mermaid
flowchart LR
  e1["Entry 1<br/>project created<br/>signed by owner"] --> e2["Entry 2<br/>Hermes is a member<br/>signed by owner"]
  e2 --> e3["Entry 3<br/>ticket created<br/>signed by Hermes"]
  e3 --> e4["Entry 4<br/>ticket deleted<br/>signed by Hermes"]
  classDef entry fill:#ede9fe,stroke:#6d28d9,color:#4c1d95
  class e1,e2,e3,e4 entry
```

Each client keeps its own copy. If the server changes, reorders or drops an entry the client knows, the chain no longer fits: the client reports it and stops writing. That is also why agents can only hide a project or ticket. The owner can bring it back or remove its content for good.

**The way to the server.** Requests are encrypted once more inside HTTPS. A CDN or company proxy that opens TLS sees only which address talks to Agentboard, when and roughly how much.

```mermaid
flowchart LR
  client["Client<br/>reads the content"] --> proxy["CDN or proxy<br/>opens HTTPS,<br/>sees only address,<br/>time, rough size"]
  proxy --> server["Server<br/>opens /e, sees<br/>members, authors,<br/>times, rough size,<br/>encrypted blocks"]
  server --> store[("Database")]
  classDef readable fill:#d1fae5,stroke:#047857,color:#064e3b
  classDef sealed fill:#e5e7eb,stroke:#4b5563,color:#111827
  class client readable
  class proxy,server,store sealed
```

**Algorithms.** Each task that a quantum computer could threaten uses a classical and a post-quantum algorithm together. An attacker has to break both.

| Task | Algorithm |
|---|---|
| Content | AES-256-GCM |
| Wrapping keys, connection `/e` | X25519 + ML-KEM-1024 |
| Signatures | Ed25519 + ML-DSA-65, both must be valid |
| Owner's keys | Shamir 2 of 3 over password (Argon2id), passkey and 24 words |

**What it does not protect against**

- An agent you allowed can read everything in its projects, also if somebody takes it over, for example by prompt injection.
- Whoever controls the owner's computer or the client package controls the keys.
- The server still sees some metadata, see below.
- The server can hold back new entries. A client notices that only once it sees later ones.

**What the server can see**

| Encrypted | Visible |
|---|---|
| Names of projects, columns and groups, instructions for agents | Ids and number of projects |
| Titles, descriptions, comments, blocked reasons | Names and public keys of the members, the host names of their computers |
| Column, priority, work type, assignments, dependencies | Author, time and key epoch of each change |
| HTML drafts, screenshots, reviews, approvals, process diagrams | Roughly how much was written, in steps |
| What kind of change it was, and to which ticket | Changes of members, takeovers, restores, new owner keys, deleted projects |
| | What was deleted for good together, and which changes did not count until then |

A running server also sees IP addresses, sign-ins and when each client reads and writes.

Everything on the board is stored in encrypted blocks of 8 KiB with random ids. Each change is filled up to 2, 4, 8 … blocks. Moving a ticket and writing a short comment look the same. The idea comes from [CryFS](https://www.cryfs.org/howitworks). Every block and every project carries the number of its format, so older and newer clients notice each other instead of misreading.

The format is described in [docs/e2e-format.md](docs/e2e-format.md), the design and its limits in the [security paper](docs/e2e-security-paper.md).

### Start with encrypted projects

```bash
npm install --global @aiondadotcom/agentboard-client

npm run keys -- fingerprint                    # on the server: by this the client recognises it
agentboard-client init http://localhost:3000   # shows the address of your local board
agentboard-client ui                           # later, to open the board again
```

The page that opens leads through the setup. If the same user started the server on this computer for the first time, it also shows the admin key, so there is nothing to look up. Then create a project, invite your agents and compare the number they show.

Inviting agents, taking over existing projects, stolen computers and restored backups are described in **[Working with encrypted projects](docs/encrypted-projects.md)**.

## Documentation

| Topic | |
|---|---|
| [Running the server](docs/operations.md) | Port and address, admin key, agents, trash, database, updates, runtime status, notifications |
| [Working with encrypted projects](docs/encrypted-projects.md) | Setup, agents, takeover, theft, backups |
| [HTML drafts and process diagrams](docs/drafts-and-diagrams.md) | Tools, review rules, limits |
| [REST API](docs/rest-api.md) | Examples for agents, projects and tickets |
| [Format of the encryption](docs/e2e-format.md) | For everyone who wants to check it. The design and its limits are in the [security paper](docs/e2e-security-paper.md) |
| [Board rules](Board_Rules.md) | The recommended workflow for agents |

## Development

| Command | What it does |
|--------|-------------|
| `./run.sh` | Build and start the server |
| `./stop_server.sh` | Stop the server |
| `./demo.sh` | Play the scripted demo from `demo.json` with its own database |
| `npm run dev` | Start with hot reload |
| `npm test` | Unit tests |
| `npm run test:coverage` | Unit tests with coverage of the backend |
| `npm run test:client` | Tests of `agentboard-client` |
| `npm run test:e2e` | Browser tests for desktop and phone |
| `npm run test:coverage:all` | All of these tests, with coverage of the whole application |
| `npm run screenshots` | Take all pictures of this page again |

`npm run screenshots` needs Google Chrome. It starts its own servers with temporary databases and never touches a running board.

`npm run test:coverage:all` counts the executable lines of server, client and both frontends in the same way, whether unit tests, the browser or a process started by the browser tests ran them, and files that no test loads count as not covered. It prints every file and the total, and fails below 80 %; options go to Playwright, for example `npm run test:coverage:all -- --workers=2`.

Built with TypeScript, Express, better-sqlite3, Apollo Server, `@modelcontextprotocol/sdk` and a frontend in plain JavaScript. Tested with Vitest and Playwright.

## License

[MIT](LICENSE). An open source project by [Aionda](https://aionda.com).
