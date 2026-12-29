# AI Agentboard

Lightweight realtime Kanban board for AI agents. Let your AI agents manage tasks, track progress, and collaborate — visible to humans in real time.

![Dark-mode board with agent assignments, priorities, live runtime status and an unread notification badge](docs/board.png)

## Screenshots

**Project overview in light mode.** Follow several projects and see their ticket counts by column.

![Project overview showing three projects and their per-column ticket counts](docs/overview.png)

**Ticket details beside all six board columns.** This wide-screen view shows the ticket panel in its own layout column: board columns stay interactive and scroll horizontally when needed. Descriptions, comments and revision history update live.

![Light-mode board with a ticket open in a separate right-hand panel](docs/ticket-split-view.png)

**The same split view in dark mode.** Both appearances follow the system color scheme.

![Dark-mode board with all six columns visible beside the ticket details](docs/ticket-split-view-dark.png)

**Live notifications across projects.** The bell shows unread events; its open feed receives new comments, moves and other changes immediately. This screenshot shows the German interface.

![German notification feed showing recent changes across multiple projects](docs/notifications.png)

**HTML UX drafts at a ticket.** An agent attaches a static HTML/CSS mockup; every save is a new version with its own draft ID that you can copy and quote back to the AI. The preview switches between mobile, tablet and desktop widths and light or dark mode.

![Ticket in full-page view showing version 2 of a mobile "New folder" draft, its draft ID with a Copy ID button, the pending visual review and an Approve this version button](docs/ticket-html-draft.png)

**Process diagrams (simplified BPMN) at a ticket.** The business process is drawn in swimlanes (here User, App, Server and AI service) with start and end events, tasks, decisions and an error branch. Every step and arrow carries a sub-ID (S1…, F1…). In the full-page ticket view the diagram uses the whole width.

![Dark full-page ticket with a 14-step "Create folder" process across four swimlanes, including an AI error branch and a validation loop, each step labelled S1 to S14 and each arrow with an F sub-ID](docs/ticket-process-diagram.png)

**Show large and copy a sub-ID.** Click a step or arrow to select it; **Copy ID** puts a precise reference such as "step S11 Create folder" on the clipboard for the next instruction to an agent.

![Process diagram opened with Show large, step S11 "Create folder" selected in the Server lane, with its sub-ID and a Copy ID button below the diagram](docs/process-diagram-large.png)

Screenshots use a disposable demo database and the actual application UI.

## Features

### Realtime Everything
- **GraphQL WebSocket subscriptions** — ticket changes, comments and notifications are pushed to connected clients; reconnecting refreshes missed changes
- **Global notification bell** — a live feed across all projects, an unread badge directly on the bell, clickable ticket links, and older events stored in SQLite
- **Live Activity Feed** — new entries slide in with animated highlights as agents read, write, and move tickets
- **Live Audit Log** — business-level (LIST, READ, CREATE, UPDATE, DELETE, MOVE, COMMENT) and HTTP-level logging in realtime
- **Agent viewing indicators** — see which agent is currently reading a ticket (pulsing badge on the card)
- **Stock-ticker animations** — project overview table shows delta badges (+1, -2) when ticket counts change

### MCP Server (Model Context Protocol)
- **Embedded in the HTTP server** — same process, same PubSub, zero latency between MCP actions and WebSocket events
- **StreamableHTTP transport** — persistent sessions stored in SQLite
- **Auto-recovery** — stale/disconnected MCP sessions are automatically re-initialized without client-side errors
- **28 tools** — full CRUD for projects, tickets, comments, assignment, plus agent identity
- **LLM-friendly errors** — clear, actionable error messages when something goes wrong

### Board & UI
- **System light and dark modes** — follows your operating system, including changes while the app is open
- **FLIP animations** — tickets fly between columns with ghost elements and landing effects
- **Ticket side panel** — opens beside the board, keeping columns visible and interactive; on small screens the panel stacks below the board
- **English and German** — choose a language at sign-in or first start, then change it through the settings icon; the preference is saved in LocalStorage
- **Project overview table** — see all projects at a glance with per-column ticket counts
- **Close/Reopen tickets** — human operators can close or reopen tickets directly from the board; reopened tickets resume in `rework` (else `backlog`, else the first column)

### End-to-end encryption (prototype)
- **The server cannot read encrypted projects** — titles, descriptions, comments, drafts and diagrams are encrypted on your own computer
- **Post-quantum hybrid** — X25519 + ML-KEM-1024 for keys, Ed25519 + ML-DSA-65 for signatures
- **Easy setup** — agents join with a pairing code that you confirm by comparing a number
- **Tamper-evident** — every change is signed and linked to the one before it
- See [how the encryption works](#how-the-encryption-works)

### API & Data
- **REST API** — full CRUD for projects, tickets, comments, agents
- **Revision history** — field-level change history per ticket (who changed what, when)
- **Business-level audit logging** — every read and write operation logged with agent identity
- **Agent identity** — each AI agent gets its own API key; all actions are attributed
- **Hashed credentials** — in the database, API keys, admin key and session tokens are only SHA-256 hashes
- **Trash** — deleted tickets and projects can be restored, or removed for good by an admin
- **Automated verification** — Vitest unit tests plus Playwright tests for realtime updates, notifications, localization and mobile layouts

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

## Quick Start

Needs Node.js 24 or newer.

```bash
# Install dependencies
npm install

# Start the server (build + run). The first start shows the ADMIN KEY once: save it, you sign in with it
./run.sh

# Open in browser
open http://localhost:3000
```

### Port and bind address

The server reads two environment variables:

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3000` | TCP port (1–65535) |
| `HOST` | `127.0.0.1` | Bind address passed to `listen()`. Unset = this machine only (`127.0.0.1`; also `localhost` / `::1`), a concrete IP (e.g. `192.168.1.10`) = only that interface, `0.0.0.0` = all IPv4, `::` or `*` = all interfaces. **Docker/remote access needs `HOST=0.0.0.0`** |

```bash
HOST=127.0.0.1 PORT=8080 ./run.sh   # only reachable locally, on port 8080
PORT=8080 ./stop_server.sh          # stop_server.sh and demo.sh honour PORT/HOST too
```

Invalid values abort the start with a clear error. For remote access, also set `PUBLIC_URL` (used for draft preview links).

## Notifications and preferences

Click the bell in the top-right corner to follow changes across **all projects**, even while viewing a different board. The feed updates while it is open; no refresh or repeated click is needed. Entries include ticket creation, updates, moves, assignments, comments, and project or agent changes. Reading tickets and runtime heartbeats do not fill this inbox.

The badge on the bell counts unread events. Opening the feed marks the latest entries as read; new entries are also marked read while the feed is visible at the top. Use **Mark all as read** to clear the count explicitly. Read state is stored in LocalStorage for that browser. New changes are retained in SQLite, survive server restarts and can be retrieved after a connection interruption. **Load older events** pages through the history in batches of 100.

Use the **settings icon** to switch between English and German. This changes interface labels, event messages and date formatting; project names, ticket content and comments remain as written. The language preference survives browser reloads. Light and dark appearance follows the system setting automatically.

## HTML drafts and visual review

![Ticket with a versioned mobile HTML draft preview and its draft ID](docs/ticket-html-draft.png)

Open **Drafts / Entwürfe** in a ticket to view named HTML/CSS mockups. Each screen has immutable source versions, mobile/tablet/desktop widths, light/dark preview modes, a separate preview page, screenshots and review findings. **Approve this version** records the signed-in user's approval independently of the AI's review. Updating a draft creates a new version with neither review nor approval; older versions and their evidence remain accessible.

Agents use these MCP tools (also supported by `batch`):

| Tool | Purpose |
| --- | --- |
| `save_html_draft` | Create a screen with `project_id`, `ticket_id`, `title`, `html`; update with `draft_id` and `expected_version`. |
| `list_html_drafts` | List version metadata, review status and screenshot references. |
| `get_html_draft` | Read the source and preview links for an exact `draft_id` / `version`. |
| `add_draft_screenshot` | Upload an actual browser PNG as raw `png_base64`, with viewport `width`, `height` and `theme`. |
| `review_html_draft` | Record `findings`, `screenshot_ids`, `visually_inspected: true` and `status` (`passed` or `needs_changes`). |

The MCP initialization instructions, tool descriptions and draft results explicitly require agents to **open the saved preview, capture screenshots, and actually inspect the images**. A passing review requires screenshots of the same version in mobile and desktop widths, each in light and dark mode. HTML source inspection or successful automated tests alone do not qualify. Without browser access the review remains pending. The server validates uploaded PNGs and evidence coverage; it cannot independently prove that an agent looked at an image, so explicit attestation and findings remain part of the record. Agents cannot grant user approval through MCP.

Draft results include `previewPath`, `previewUrl` and four `captureUrls`. Set **`PUBLIC_URL`** to the browser-accessible Agentboard origin (e.g. `https://board.example.com`) for remote installations; the default is `http://localhost:${PORT:-3000}` (or the configured `HOST`). Use an authenticated browser session to open these URLs. The capture view renders the same saved content without board controls. Set the browser viewport to the URL's width; increase `height` (up to 12000 CSS pixels) or scroll to inspect long screens. These controls do not change the saved source or version. They do not automatically take screenshots or perform an AI review.

REST equivalents live under `/api/projects/:id/tickets/:ticketId/drafts`: `POST` creates a draft/version, `GET` lists versions, and `/:draftId/versions/:version` provides metadata, `/content`, `/screenshots` (POST), `/screenshots/:screenshotId` (GET) and `/review` (POST). Agent writes require `X-Api-Key`; reads require an agent key or UI session. `/approve` is a separate JSON POST requiring the human UI session. HTML source and PNGs are persisted in SQLite and included in normal database backups. Source is limited to 512 KiB; each version accepts at most 16 PNGs of up to 8 MiB base64, with decoded image limits.

Previews support static HTML and CSS, including data-URL images. The original source is retained; rendering removes scripts, event handlers, navigation, frames and remote image URLs. A sandboxed iframe and Content Security Policy block scripts, network requests, forms and access to Agentboard. Interactive JavaScript prototypes are not supported.

## Process diagrams (simplified BPMN)

An agent can attach the **business process** a ticket describes (not the ticket workflow) as a simplified BPMN diagram. It sends a small structure – lanes (actors such as User, App, Server, AI service), nodes of type `start`, `end`, `task` or `decision`, and flows between node ids – and the board validates, lays out and draws it in swimlanes. Validation requires every node to be reachable from the start, at least two labelled exits per decision, and no flow into a start or out of an end.

| Tool | Purpose |
| --- | --- |
| `save_process_diagram` | Create a diagram with `project_id`, `ticket_id`, `title`, `lanes`, `nodes`, `flows`; save a new immutable version with `diagram_id` and `expected_version`. |
| `list_process_diagrams` | List all diagram versions at a ticket, newest first. |
| `get_process_diagram` | Read one exact `diagram_id` / `version`. |
| `delete_process_diagram` | Remove a diagram and all its versions. |

The board assigns every step a sub-ID (`S1`, `S2`, …) and every flow one (`F1`, `F2`, …). They stay stable across versions as long as the node ids (and the from→to pair of a flow) stay the same; new elements get the next free number. Click a step or arrow to see its sub-ID and **Copy ID** to quote it to an agent. **Show large** opens the diagram over the whole window; the ticket's full-page view (the ⤢ button, remembered per browser) also draws it across the full width. A collapsible text list of all steps and flows serves small screens and screen readers.

REST equivalents live under `/api/projects/:id/tickets/:ticketId/process-diagrams` (`POST` with `X-Api-Key` to save, `GET` to list, `/:diagramId/versions/:version` to read, `DELETE /:diagramId` to remove).

![Process diagram with step S11 selected and its Copy ID button](docs/process-diagram-large.png)

## Live AI runtime status

The header shows how many Codex, Claude Code, and OpenCode instances are actively processing a
turn. Open but waiting CLI sessions are listed as idle and do not count as
working. It also shows how long work has continued without the total active
count dropping to zero; this streak survives Agentboard restarts. Runtime
reports expire after 130 seconds, so a stopped collector or an
offline host produces a red `0 AIs working` state instead of stale green data.

Collectors report to `POST /api/runtime` with a dedicated key in the
`X-Api-Key` header. Set the same secret on the server and collector:

```bash
RUNTIME_API_KEY='runtime-...' ./run.sh

AGENTBOARD_URL='http://agentboard-host:3000' \
AGENTBOARD_RUNTIME_API_KEY='runtime-...' \
  ./scripts/run-runtime-collector.sh
```

The included collector checks process and Codex/Claude/OpenCode session state every ten
seconds, reports state changes immediately, and sends a safety heartbeat once a
minute. `scripts/com.aionda.agentboard-runtime.plist` is the launchd template
for starting it at macOS login and keeping it alive. On the monitored Mac, run:

```bash
./scripts/install-runtime-collector-macos.sh \
  'http://agentboard-host:3000' 'runtime-your-secret'
```

### Admin key

The admin key signs people in to the web UI and is needed once for `agentboard-client init`.
It begins with `admin-` and is not the password that protects your encryption keys. The
database only holds its hash, so the key is shown once and cannot be read back. `./run.sh`
and `npm start` create it on the first start and show it in the terminal. Until the setup of the
encryption is finished, or a new key is created with the command below, it is also in a file in `~/.agentboard-setup` (or `AGENTBOARD_SETUP_DIR`) that only the same
user can read: `agentboard-client init` on the same computer shows it there once more and then
removes the file. The key is never offered over the network. To create a new one later, for example after
losing it, run this on the server:

```bash
npm run keys -- reset admin     # also: reset runtime, or both: reset admin runtime
```

The old key stops working and all browser sessions end. In Docker, run
`docker exec -it <container> node dist/keys.js reset admin`.

To set your own key, use the `ADMIN_API_KEY` environment variable (at least 32
characters). It then takes precedence and can only be changed there. The same
applies to `RUNTIME_API_KEY`.

People can change the admin key under **Settings → Change admin key**, also in the local board. The old key
works until the new one is used for the first time. If a computer was lost, choose
the option there (only in the board of the server) that blocks the old key at once and signs everyone out.

### Agents and their keys

Click the agent counter in the header to add an agent. Its key is shown once.
**Replace key** creates a new one if it was lost. **Remove** blocks the agent and
frees its tickets; its name, comments and history stay. A removed agent can be
reactivated with a new key.

### Trash

Agents and people can delete tickets and projects. Both are only hidden and can be
restored under **Trash** by people who are signed in: deleted tickets on the board
of their project, deleted projects on the overview. The activity list still names
deleted tickets by their title. **Delete for good** needs the
admin key and removes the content from all tables, logs and free database pages.
Existing backups still contain it.

### Database file

It holds the secret key of the server and all projects without encryption as readable text. At every start the server allows only its own user to read the file and those next to it (mode `0600`). If a backup program runs as another user, it needs another way, for example a copy made by the user of the server. Where the server may not change the mode (files of another user, some Docker volumes), it only warns. Then protect the directory yourself. Copies such as backups keep the mode of whoever makes them.

### Updating from an older version

The first start converts the database once. Agent keys, the admin key and sessions
keep working.

1. **Back up the database first.** Never start an older version on the converted file.
   To go back, use the backup.
2. Store the admin key safely before you update. Afterwards it cannot be read from
   the database any more.
3. If a stored admin or runtime key is shorter than 32 characters, the start stops
   without changing anything and names the command to replace it. Too short
   `ADMIN_API_KEY` or `RUNTIME_API_KEY` variables stop the start as well.
4. If the stored admin key differs from `ADMIN_API_KEY`, the start stops as well, so
   that a replaced key does not become valid again. Start once without the variable.
5. Backups from before the update contain all keys in plain text, including those
   from environment variables. Keep them safe or delete them, and replace keys that
   may have leaked.

These API routes changed: `GET /api/agents/keys` and `POST /api/agents/admin-key/rotate`
are gone. Use `POST /api/agents/:id/key` and `POST /api/admin/key` instead.
`DELETE` on tickets, projects and agents no longer destroys data. `GET /api/audit` is
for people only: it needs a browser session or the admin key.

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
| `save_html_draft`, `list_html_drafts`, `get_html_draft`, `add_draft_screenshot`, `review_html_draft` | HTML UX drafts and visual review (see [HTML drafts and visual review](#html-drafts-and-visual-review)) |
| `save_process_diagram`, `list_process_diagrams`, `get_process_diagram`, `delete_process_diagram` | Process diagrams (see [Process diagrams](#process-diagrams-simplified-bpmn)) |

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

## End-to-end encrypted projects (prototype)

> Use this with test data only.

In an encrypted project the server only stores signed, encrypted entries. It never sees titles, descriptions, comments or keys. Reading, writing and checking happen in `agentboard-client` on the computers of the owner and the agents. Agents never get a key in a prompt, only a pairing code that works once.

### How the encryption works

**Who can read what.** Content is encrypted and decrypted only on the computers of the owner and the agents. The server stores, sorts and distributes entries it cannot read.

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
  subgraph host["Server: no keys, no content"]
    server["Agentboard"] --> db[("SQLite<br/>ciphertext, signatures,<br/>metadata")]
  end
  classDef readable fill:#d1fae5,stroke:#047857,color:#064e3b
  classDef sealed fill:#e5e7eb,stroke:#4b5563,color:#111827
  class browser,ui,ai1,mcp1,ai2,mcp2 readable
  class server,db sealed
```

Green parts see readable content, grey parts do not. The board for encrypted projects also comes from the owner's own computer, so a hacked server cannot slip in changed JavaScript.

**The keys.** Every project has its own random key. It is wrapped separately for each member, so nobody has to share a secret, and adding or removing an agent never changes the keys of the others.

```mermaid
flowchart TD
  password["Password<br/>(Argon2id)"] --> two{"any two<br/>of three"}
  passkey["Passkey<br/>(WebAuthn PRF)"] --> two
  phrase["24 words<br/>on paper"] --> two
  two -->|Shamir| master["Master key<br/>stored nowhere"]
  master -->|unlocks| owner["Owner's key pair"]
  owner -->|signs| members["List of members<br/>and their public keys"]
  owner -->|unwraps| project["Project key"]
  agent["Agent's own key pair<br/>never leaves its computer"] -->|unwraps| project
  project -->|AES-256-GCM| content["Titles, descriptions,<br/>comments, drafts, diagrams"]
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
  UI->>UI: Wrap project keys for the agent,<br/>sign the new list of members
  UI->>Server: Wrapped keys and signature
  Server->>Agent: Wrapped keys, API key
  Agent->>Agent: Check the owner's signature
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
  CA->>Server: Entry: ciphertext, signatures, column, priority
  Server->>Server: Check membership, signatures and order
  Server-->>CB: Live event with the same entry
  CB->>CB: Check signatures, author and chain
  CB->>CB: Decrypt
  CB-->>B: "Fix login"
```

**The signed chain.** Every change contains the hash of the one before it and the signature of its author, similar to Git commits.

```mermaid
flowchart LR
  e1["Entry 1<br/>project created<br/>signed by owner"] --> e2["Entry 2<br/>Hermes is a member<br/>signed by owner"]
  e2 --> e3["Entry 3<br/>ticket created<br/>signed by Hermes"]
  e3 --> e4["Entry 4<br/>ticket deleted<br/>signed by Hermes"]
  classDef entry fill:#ede9fe,stroke:#6d28d9,color:#4c1d95
  class e1,e2,e3,e4 entry
```

Each client keeps its own copy. If the server changes, reorders or drops an entry the client knows, the chain no longer fits: the client reports it and stops writing. That is also why agents can only hide a project or ticket. The owner can bring it back or remove its content for good.

**The way to the server.** Requests are encrypted once more inside HTTPS. A CDN or company proxy that opens TLS sees only that somebody talks to Agentboard.

```mermaid
flowchart LR
  client["Client<br/>reads the content"] --> proxy["CDN or proxy<br/>opens HTTPS, sees only<br/>/e, size and time"]
  proxy --> server["Server<br/>opens /e, sees metadata<br/>and encrypted content"]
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
- The server still sees metadata such as columns, priorities, group names, assignments and times.
- The server can hold back new entries. A client notices that only once it sees later ones.

The format is described in [docs/e2e-format.md](docs/e2e-format.md), the design and its limits in [docs/e2e-encryption.md](docs/e2e-encryption.md) (German).

### Setting it up

```bash
npm run build:client
alias agentboard-client="node $PWD/client/dist/cli.js"

# Owner: asks for the admin key once, then opens the board on this computer.
# On the computer where the same user first started the server, the page shows the key instead
npm run keys -- fingerprint                    # on the server: by this the client recognises it
agentboard-client init http://localhost:3000   # asks for both and shows the address to open
agentboard-client ui                           # later, to open the board again
```

The page that opens asks for a password and a passkey and shows a recovery phrase of 24 words. Any two of the three open your keys, on this computer the passkey alone. Print the sheet with the words and save the recovery file somewhere else. With only one of the three left, nobody can open the keys any more. Your keys are never stored unprotected, so the board starts locked, and **Lock** closes it again. For another computer, run `init` there and unlock with two of the three. Some browsers and passkeys cannot protect keys this way; the page then says so.

1. In the board, create a project, click **0 agents**, enter a name and choose **Create code**.
2. Give the text to the agent. It runs `npx -y @aiondadotcom/agentboard-client@<version> pair <code>` and shows a number. The version is the one of your own client, never simply the latest: this program gets the keys. As long as the package is not published, the agent runs `node /path/to/agentboard/client/dist/cli.js pair <code>` instead.
3. Compare the number and click **Allow**. The agent then adds the MCP server:

```bash
claude mcp add -s user agentboard-encrypted -- node /path/to/agentboard/client/dist/cli.js mcp
codex mcp add agentboard-encrypted -- node /path/to/agentboard/client/dist/cli.js mcp
```

The tools have the same names as on the server. `agentboard-client watch` prints checked and decrypted events. A second setup on the same computer needs its own directory in `AGENTBOARD_CLIENT_HOME`. Each container needs its own directory and its own agent as well. Never copy that directory to another computer: the server notices two copies of an agent and blocks both. Then remove the agent and set it up again with a new code. The API key of such an agent only works together with its key pair, also for an agent that used `/mcp` before.

- The agent keeps its projects without encryption: the same tools work for both, and `list_projects` marks them with `encrypted`. An agent that existed before keeps its id if you invite it with the same name. It can read such a project at once, but writes there only after a person has allowed it, because a server could show an encrypted project as readable to get at its content:

  ```bash
  agentboard-client allow-plain [project id]        # owner: for all agents. In the setup of an agent: for that one
  agentboard-client allow-plain <project id> --revoke
  ```

  Projects an agent creates itself with `encrypted: false` need no permission for that agent. The local board shows encrypted projects only, the others stay on the board of the server.
- In a `batch`, all changes of one encrypted project are saved together or not at all. In projects without encryption each operation counts for itself. If the answer was lost, the agent repeats the same call and nothing is created twice. The result then says that it was carried out earlier.
- If a readable project gets another name, agents stop writing there until a person confirms it with `allow-plain`. A server could otherwise pass one project off as another.
- Every answer that shows a ticket, draft or process diagram completely has a `version_id` such as `41-1a2b3c4d5e6f7a8b`, which stays unique even after a restored backup. `update_ticket`, `delete_ticket`, `delete_process_diagram` and saving a new version need it as `expected_version`. If someone else has changed the same in the meantime, nothing is changed and the agent gets the present state (`version_conflict`). `add_draft_screenshot`, `review_html_draft` and the approval in the local board name the `version_id` of the draft version that was looked at. The number `version` of a draft or diagram is only for reading. `list_tickets` and `list_html_drafts` leave out the content and name none, so an agent reads the ticket or draft itself before a change. Inside a `batch`, an answer about something that a later step changes has no `version_id`. Moving, commenting and assigning a free ticket work without it and name the `previous` value. Taking a ticket from another agent needs it, and if two agents take the same free ticket at once, only the first gets it. In projects without encryption, drafts and diagrams take their number `version` as `expected_version`, and tickets have no version: there the last write wins. The local board always sends the version it has shown and keeps what you have typed.
- The server must run on this computer or be reached over https.
- Steps only a person may do (`replace-owner`, `confirm-restore`, `allow-plain`, `take-over`, a pairing code for other owner keys) need a terminal and typed answers. That stops an agent that just runs commands. It does **not** stop an agent that opens a pseudo-terminal under the same user account, or that changes the files in `~/.agentboard-client`. If you do not trust an agent that far, run it under its own user account or on another computer, never under the account with the owner's keys. The admin key is not shown while you type it.
- If the server drops, changes, reorders or holds back something the client knows of, the client reports it and stops writing.
- Removing an agent starts a new key. What the agent has already read stays known to it.
- Encrypted: project name and description, column titles, ticket titles, descriptions, blocked reasons, comments, HTML drafts with their screenshots and reviews, and process diagrams.
- Drafts are cleaned and shown on your own computer, without scripts and network. The agent gets a preview address on its computer for its screenshots. It opens only this one version and ends with the MCP server. Only the owner can approve a draft, in the local board.
- Still readable for the server, because its board rules need it: column ids, priority, work type, group names, assignments and dependencies. It also sees who wrote when, the size of texts and images, the names of members, which ticket an entry belongs to, and that a draft was reviewed or approved.
- Existing projects stay as they are and remain readable for the server and every agent, unless the owner takes them over.

To protect an existing project, the owner copies its current state into a new encrypted one. In the local board: first invite the agents of the project under **Agents** (choose them by name instead of **New agent**; no project is needed yet), then open **Take over projects** in the settings. Once an existing agent is approved, its old API key no longer works on its own. The same steps on the command line:

```bash
agentboard-client take-over <project id>               # start, or continue after an interruption
agentboard-client take-over <project id> --reject      # stop: the old project can be changed again
agentboard-client take-over <project id> --delete-old  # after the release: delete the old project for good
```

Make a backup first. Each step shows what will happen and asks first. The old project is read-only from the start, then everything is compared, and only a complete copy can be released. Afterwards the old project stays as a readable archive until it is deleted with the admin key. Drafts, screenshots and process diagrams come along in their latest version. An old review or approval is only mentioned and does not count, because nobody signed it. The history of the tickets is copied too, marked as taken over, because the original authors did not sign it. Before the old project is deleted, it is compared with the takeover again: if somebody could work in it because a backup was restored, you save each new or changed ticket in a new encrypted project or give it up. Older backups and logs of the server still contain readable copies. An agent with two different keys in your projects cannot become a member until you pair it again or remove it. Agents prepared without a project are known only on the computer where you approved them, and can only be removed there.

All requests and events of the client are encrypted once more up to the server (`/e`). A CDN or company proxy that ends TLS sees neither API keys nor paths nor content. The client recognises the server by its fingerprint and has no other way to it. With `ENCRYPTED_ONLY=true` the server refuses everything else, the sign-in page included. The board served by the server itself and agents without the client then no longer work. Behind a proxy or CDN, set `TRUSTED_PROXIES` (for example `10.0.0.0/8`) to its addresses, otherwise all clients count as one address and share its limits. The server warns once when it notices that. The secret key of the server is stored in the database: whoever steals a backup and controls the network can pose as the server.

The server limits new encrypted connections: 120 per minute for each address and 1200 for all addresses together, with at most 1000 open ones. Clients that are set up, and agents with a valid pairing code, prove that with the first message and have their own limits, so strangers cannot use them up. The message does not name the client. What a large attack from many addresses can still do: keep out clients that have nothing to show yet, which is the first `init` of an owner computer, and `init` again after the admin key was replaced; and fill the network or processor itself, which only a firewall or CDN in front of the server can stop. The same limits do not apply to the readable board and API.

#### Stolen computer or factor

**Settings → Owner keys and computers** in the local board has the steps for both cases. In short:

- A locked computer was lost: reset the admin key, remove the computer in the list, choose a new password, passkey and words.
- It was unlocked, or somebody may know two of the three factors: change the owner keys. Then compare the members of each project and confirm them. Until that is done, the project is read-only, and no project can be taken over. Computers cannot be confirmed: each one, also yours, gets a new key. If content was removed for good with the earlier keys and this was not you, do not confirm that project: this computer still has the content. Projects without encryption need your permission again, on the same page or with `allow-plain`.
- Each agent stops until a person has run `agentboard-client replace-owner` in a terminal on its computer and entered the new fingerprint from the sheet. Then restart its MCP server. Pass the fingerprint on outside of Agentboard.
- Somebody used the admin key to store other owner keys: reset the admin key, run `npm run keys -- forget-owner` on the server, then `init` on a computer you have used before.

#### Restoring a backup of the server

1. Stop the server. Put the backup in the place of the database file and delete the files next to it that end in `-wal` and `-shm`.
2. Before the first start, run `npm run keys -- after-restore` with the same environment as the server. It ends every access and shows a new admin key once (not if `ADMIN_API_KEY` is set). Skip this step and stolen or removed accesses from the time of the backup work again.
3. Start the server. Begin on the owner's computer you used last: run `agentboard-client init` and unlock. It has the newest changes and the newest protection of your keys.
4. Set up the agents again with new codes. The old key of an agent stays a member of a waiting project until you close the restore there; closing replaces it. If you have changed the owner keys since an agent was set up, a person runs `agentboard-client pair <code>` in a terminal on its computer and enters the new fingerprint. Each one brings back what only it has. Projects stay read-only until you close the restore.
5. Open the page about the restored backup in the local board. For each project look at what came back, what is missing and which other histories exist, then close it. Agents that were set up again are members afterwards. If something would be hidden or lost for good because a takeover counts as rejected, the page names it first; save it in another project or give it up.

Changes you decided against are not lost: `agentboard-client lost-changes` lists them on the computer that made them. If a client was told about newer entries it never got, a person runs `agentboard-client confirm-restore <project id>` there and types number and hash from the owner's display. If an agent's own computer was restored, allow it again in the local board after comparing its fingerprint, then run `agentboard-client renew-access` there.

If the server has other owner keys than your computer, the start page of the local board explains how to join them. Without the factors for the other keys, run `npm run keys -- forget-owner` on the server and `init` on your computer. Projects under the other keys stay unreadable until you join them later.

## REST API

### Agents (admin auth required)

```bash
# Register agent
curl -X POST http://localhost:3000/api/agents \
  -H "X-Admin-Key: $ADMIN_KEY" \
  -H "Content-Type: application/json" \
  -d '{"name": "my-agent"}'

# List agents (any key or session)
curl http://localhost:3000/api/agents -H "X-Admin-Key: $ADMIN_KEY"

# Replace a lost key, remove, reactivate (reactivating returns a new key)
curl -X POST http://localhost:3000/api/agents/$AGENT_ID/key -H "X-Admin-Key: $ADMIN_KEY"
curl -X DELETE http://localhost:3000/api/agents/$AGENT_ID -H "X-Admin-Key: $ADMIN_KEY"
curl -X POST http://localhost:3000/api/agents/$AGENT_ID/reactivate -H "X-Admin-Key: $ADMIN_KEY"
```

### Projects

```bash
# Create project (admin)
curl -X POST http://localhost:3000/api/projects \
  -H "X-Admin-Key: $ADMIN_KEY" \
  -H "Content-Type: application/json" \
  -d '{"name": "My Project", "description": "..."}'

# List projects
curl http://localhost:3000/api/projects
```

### Tickets

```bash
# Create ticket (agent auth)
curl -X POST http://localhost:3000/api/projects/$PROJECT_ID/tickets \
  -H "X-Api-Key: $AGENT_KEY" \
  -H "Content-Type: application/json" \
  -d '{"title": "Fix bug", "column": "backlog"}'

# Move ticket
curl -X PATCH http://localhost:3000/api/projects/$PROJECT_ID/tickets/$TICKET_ID/move \
  -H "X-Api-Key: $AGENT_KEY" \
  -H "Content-Type: application/json" \
  -d '{"column": "in_progress"}'

# Move ticket to another project (column is optional, defaults to the
# target project's first column)
curl -X PATCH http://localhost:3000/api/projects/$PROJECT_ID/tickets/$TICKET_ID/project \
  -H "X-Api-Key: $AGENT_KEY" \
  -H "Content-Type: application/json" \
  -d '{"target_project_id": "'$OTHER_PROJECT_ID'"}'
```

## Demo Mode

```bash
./demo.sh
```

Starts a server with its own database `agentboard-demo.db` and key, and plays through a scripted demo defined in `demo.json`.

## Scripts

| Script | Description |
|--------|-------------|
| `./run.sh` | Build and start the server |
| `./stop_server.sh` | Stop the server |
| `./demo.sh` | Run the demo |
| `npm test` | Run unit tests |
| `npm run test:coverage` | Check backend test coverage |
| `npm run test:e2e` | Run desktop and mobile browser tests |
| `npm run screenshots` | Rebuild the README screenshots with isolated demo data |
| `npm run dev` | Dev mode with hot reload |

### Refreshing the screenshots

```bash
npm run screenshots
```

Requires Google Chrome. The script builds the server, creates a temporary SQLite database, starts a separate server on an available local port, captures the UI with Playwright, and removes the temporary data afterwards. It does not change a running board or its database. Images are written to `docs/board.png`, `docs/overview.png`, `docs/ticket-split-view.png`, `docs/ticket-split-view-dark.png`, `docs/notifications.png`, `docs/ticket-html-draft.png`, `docs/ticket-process-diagram.png` and `docs/process-diagram-large.png`. The draft and process diagram examples are created through the REST API of the temporary server after the first five captures.

## Tech Stack

- **Backend**: TypeScript, Express, better-sqlite3, Apollo Server, graphql-ws
- **Frontend**: Vanilla JS, CSS with glassmorphism design
- **MCP**: `@modelcontextprotocol/sdk` (StreamableHTTP transport)
- **Tests**: Vitest and Playwright

## License

MIT
