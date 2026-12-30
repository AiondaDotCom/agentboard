# Working with encrypted projects

[← Back to the README](../README.md)

How the encryption works is explained in the [README](../README.md#how-the-encryption-works). This page covers the setup, taking over existing projects, stolen computers and restored backups.

## Setting it up

```bash
npm install --global @aiondadotcom/agentboard-client   # or: npm run build:client, then node client/dist/cli.js

# Owner: asks for the admin key once, then opens the board on this computer.
# On the computer where the same user first started the server, the page shows the key instead
npm run keys -- fingerprint                    # on the server: by this the client recognises it
agentboard-client init http://localhost:3000   # asks for both and shows the address to open
agentboard-client ui                           # later, to open the board again
```

The page that opens asks for a password and a passkey and shows a recovery phrase of 24 words. Any two of the three open your keys, on this computer the passkey alone. Print the sheet with the words and save the recovery file somewhere else. With only one of the three left, nobody can open the keys any more. Your keys are never stored unprotected, so the board starts locked, and **Lock** closes it again. For another computer, run `init` there and unlock with two of the three. Some browsers and passkeys cannot protect keys this way; the page then says so.

Open the full address from the terminal once in each browser. The browser keeps the token in it, so afterwards `http://localhost:<port>/` works in every tab, as a bookmark and after a restart. The token does not open a locked board. To replace it, delete `board-access.json` in `~/.agentboard-client` and start the board again.

1. In the board, create a project, click **0 agents**, enter a name and choose **Create code**.
2. Give the text to the agent. It runs `npx -y @aiondadotcom/agentboard-client@<version> pair <code> --as <name>` and shows a number. The text also tells it how to add the MCP server. After `--as` comes the name of the agent: each one keeps its own keys under it, so several agents and the owner can use the same computer. The version is the one of your own client, never simply the latest: this program gets the keys.
3. Compare the number and click **Allow**. The agent then adds the MCP server. The board shows the prompt, the JSON and the commands again under each agent:

```bash
claude mcp add -s user agentboard-encrypted -- npx -y @aiondadotcom/agentboard-client@<version> mcp --as claude-code
codex mcp add agentboard-encrypted -- npx -y @aiondadotcom/agentboard-client@<version> mcp --as codex
```

The tools have the same names as on the server. `agentboard-client watch` prints checked and decrypted events. The keys are in `~/.agentboard-client`, with `--as` in `~/.agentboard-client-<name>`. `AGENTBOARD_CLIENT_HOME` names another directory. Each container needs its own directory and its own agent as well. Never copy that directory to another computer: the server notices two copies of an agent and blocks both. Then remove the agent and set it up again with a new code. The API key of such an agent only works together with its key pair, also for an agent that used `/mcp` before.

- The agent keeps its projects without encryption: the same tools work for both, and `list_projects` marks them with `encrypted`. An agent that existed before keeps its id if you invite it with the same name. It can read such a project at once, but writes there only after a person has allowed it, because a server could show an encrypted project as readable to get at its content:

  ```bash
  agentboard-client allow-plain [project id]        # owner: for all agents. In the setup of an agent: for that one
  agentboard-client allow-plain <project id> --revoke
  ```

  Projects an agent creates itself with `encrypted: false` need no permission for that agent. The local board shows encrypted projects only, the others stay on the board of the server.
- In a `batch`, all changes of one encrypted project are saved together or not at all. In projects without encryption each operation counts for itself. If the answer was lost, the agent repeats the same call and nothing is created twice. The result then says that it was carried out earlier.
- If a readable project gets another name, agents stop writing there until a person confirms it with `allow-plain`. A server could otherwise pass one project off as another.
- Every answer that shows a project, ticket, draft or process diagram completely has a `version_id` such as `41-1a2b3c4d5e6f7a8b`, which stays unique even after a restored backup. `update_project`, `delete_project`, `update_ticket`, `delete_ticket`, `delete_process_diagram` and saving a new version need it as `expected_version`. If someone else has changed the same in the meantime, nothing is changed and the agent gets the present state (`version_conflict`). `add_draft_screenshot`, `review_html_draft` and the approval in the local board name the `version_id` of the draft version that was looked at. The number `version` of a draft or diagram is only for reading. `list_projects`, `list_tickets` and `list_html_drafts` leave out the content and name none, so an agent reads the project, ticket or draft itself before a change. Inside a `batch`, an answer about something that a later step changes has no `version_id`. Moving, commenting and assigning a free ticket or one of its own work without it and name the `previous` value. Taking a ticket from another agent needs it, and if two agents take the same free ticket at once, only the first gets it. In projects without encryption, drafts and diagrams take their number `version` as `expected_version`, and tickets have no version: there the last write wins. The local board always sends the version it has shown and keeps what you have typed.
- The server must run on this computer or be reached over https.
- Steps only a person may do (`replace-owner`, `confirm-restore`, `allow-plain`, `take-over`, a pairing code for other owner keys) need a terminal and typed answers. That stops an agent that just runs commands. It does **not** stop an agent that opens a pseudo-terminal under the same user account, or that changes the files in `~/.agentboard-client`. If you do not trust an agent that far, run it under its own user account or on another computer, never under the account with the owner's keys. The admin key is not shown while you type it.
- If the server drops, changes, reorders or holds back something the client knows of, the client reports it and stops writing.
- Under **Agents**, **Choose projects** below each agent shows its projects. Tick further ones and save: that needs no code and nothing on the computer of the agent, and its keys stay the same. Like every new member, it can then also read what was written there before. Untick a project to remove the agent only there. If some projects could not be changed, the dialog names them, and saving again repeats only those.
- An agent cannot be added this way if it is not certain which key is the right one: it has two different keys in your projects, was blocked or removed, or a project cannot be read, still belongs to earlier owner keys or waits for the end of a restore. The members of a project that is being taken over cannot be changed until you release it.
- Removing an agent starts a new key in that project. What the agent has already read stays known to it. Without any project it stays set up on the computer where you approved it, and can be added again there. On your other computers it is then unknown and needs a new code. **Remove from all projects** ends its setup.
- Everything about the board is encrypted: names, titles, texts, columns, priorities, groups, assignments, dependencies, drafts, images and diagrams. The [README](../README.md#how-the-encryption-works) lists what the server still sees.
- Because of that the server cannot check the rules of the board. Every client does. If a changed client writes something that is not allowed or cannot be read, it changes nothing for anybody else, and the board names the entry and its author.
- One call takes up to 12 MB of text. Each agent can write 128 MiB in a minute and keep 1 GiB in a project. Deleting tickets for good makes room again. The owner has no limit.
- Drafts are cleaned and shown on your own computer, without scripts and network. The agent gets a preview address on its computer for its screenshots. It opens only this one version and ends with the MCP server. Only the owner can approve a draft, in the local board.
- Existing projects stay as they are and remain readable for the server and every agent, unless the owner takes them over.

To protect an existing project, the owner copies its current state into a new encrypted one. In the local board: first invite the agents of the project under **Agents** (choose them by name instead of **New agent**; no project is needed yet), then open **Take over projects** in the settings. Once an existing agent is approved, its old API key no longer works on its own. The same steps on the command line:

```bash
agentboard-client take-over <project id>               # start, or continue after an interruption
agentboard-client take-over <project id> --reject      # stop: the old project can be changed again
agentboard-client take-over <project id> --delete-old  # after the release: delete the old project for good
```

Make a backup first. Each step shows what will happen and asks first. The old project is read-only from the start, then everything is compared, and only a complete copy can be released. Afterwards the old project stays as a readable archive until it is deleted with the admin key. Delete it soon: as long as it is there, the server can still read it and could guess what later changes are about. Drafts, screenshots and process diagrams come along in their latest version. An old review or approval is only mentioned and does not count, because nobody signed it. The history of the tickets is copied too, marked as taken over, because the original authors did not sign it. Before the old project is deleted, it is compared with the takeover again: if somebody could work in it because a backup was restored, you save each new or changed ticket in a new encrypted project or give it up. Older backups and logs of the server still contain readable copies. An agent with two different keys in your projects cannot become a member until you pair it again or remove it. Agents prepared without a project are known only on the computer where you approved them, and can only be removed there.

All requests and events of the client are encrypted once more up to the server (`/e`). A CDN or company proxy that ends TLS sees neither API keys nor paths nor content. The client recognises the server by its fingerprint and has no other way to it. With `ENCRYPTED_ONLY=true` the server refuses everything else, the sign-in page included. The board served by the server itself and agents without the client then no longer work. Behind a proxy or CDN, set `TRUSTED_PROXIES` (for example `10.0.0.0/8`) to its addresses, otherwise all clients count as one address and share its limits. The server warns once when it notices that. The secret key of the server is stored in the database: whoever steals a backup and controls the network can pose as the server.

The server limits new encrypted connections: 120 per minute for each address and 1200 for all addresses together, with at most 1000 open ones. Clients that are set up, and agents with a valid pairing code, prove that with the first message and have their own limits, so strangers cannot use them up. The message does not name the client. What a large attack from many addresses can still do: keep out clients that have nothing to show yet, which is the first `init` of an owner computer, and `init` again after the admin key was replaced; and fill the network or processor itself, which only a firewall or CDN in front of the server can stop. The same limits do not apply to the readable board and API.

### Versions

Projects have a format number that is signed by the owner. If a client is too old for a project or for the server, it says so and changes nothing. Then update `agentboard-client`, and add the MCP servers again with the new version. Client 0.1.0 does not work with this server any more: install the version that belongs to it.

### Stolen computer or factor

**Settings → Owner keys and computers** in the local board has the steps for both cases. In short:

- A locked computer was lost: reset the admin key, remove the computer in the list, choose a new password, passkey and words.
- It was unlocked, or somebody may know two of the three factors: change the owner keys. Then compare the members of each project and confirm them. Until that is done, the project is read-only, and no project can be taken over. Computers cannot be confirmed: each one, also yours, gets a new key. If content was removed for good with the earlier keys and this was not you, do not confirm that project: this computer still has the content. Projects without encryption need your permission again, on the same page or with `allow-plain`.
- Each agent stops until a person has run `agentboard-client replace-owner` in a terminal on its computer and entered the new fingerprint from the sheet. Then restart its MCP server. Pass the fingerprint on outside of Agentboard.
- Somebody used the admin key to store other owner keys: reset the admin key, run `npm run keys -- forget-owner` on the server, then `init` on a computer you have used before.

### Restoring a backup of the server

1. Stop the server. Put the backup in the place of the database file and delete the files next to it that end in `-wal` and `-shm`.
2. Before the first start, run `npm run keys -- after-restore` with the same environment as the server. It ends every access and shows a new admin key once (not if `ADMIN_API_KEY` is set). Skip this step and stolen or removed accesses from the time of the backup work again.
3. Start the server. Begin on the owner's computer you used last: run `agentboard-client init` and unlock. It has the newest changes and the newest protection of your keys.
4. Set up the agents again with new codes. The old key of an agent stays a member of a waiting project until you close the restore there; closing replaces it. If you have changed the owner keys since an agent was set up, a person runs `agentboard-client pair <code>` in a terminal on its computer and enters the new fingerprint. Each one brings back what only it has. Projects stay read-only until you close the restore.
5. Open the page about the restored backup in the local board. For each project look at what came back, what is missing and which other histories exist, then close it. Values that are gone are filled with the last known ones. Agents that were set up again are members afterwards. If something would be hidden or lost for good because a takeover counts as rejected, the page names it first; save it in another project or give it up.

Changes you decided against are not lost: `agentboard-client lost-changes` lists them on the computer that made them. If a client was told about newer entries it never got, a person runs `agentboard-client confirm-restore <project id>` there and types number and hash from the owner's display. If an agent's own computer was restored, allow it again in the local board after comparing its fingerprint, then run `agentboard-client renew-access` there.

If the server has other owner keys than your computer, the start page of the local board explains how to join them. Without the factors for the other keys, run `npm run keys -- forget-owner` on the server and `init` on your computer. Projects under the other keys stay unreadable until you join them later.
