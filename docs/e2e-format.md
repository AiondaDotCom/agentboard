# Format of encrypted projects, version 2

For whoever writes a second implementation or reviews this one. The code is in `src/e2e/`, test vectors are in `tests/fixtures/e2e-vectors.json`, and `scripts/check-e2e-vectors.py` checks them with independent libraries. Format 1 was never used by a project and cannot be read any more.

The server stores **entries** and **blocks**. An entry says who wrote it, where it belongs in the chain and which blocks belong to it. What it does to the board is only inside of the blocks, as in [CryFS](https://www.cryfs.org/howitworks): all have the same size and random ids.

| The server sees | It does not see |
|---|---|
| Project id, members (ids, names, keys) and their changes | Names of the project, columns and groups |
| Author, time and epoch of each entry | What kind of change it is, and to which ticket |
| Roughly how large an entry is, in steps | Exact sizes, number of changes |
| Deletion, takeover, restore, new owner keys | Column, priority, work type, assignment, dependencies |
| Which blocks were removed for good together, and which entries did not count until then | Titles, texts, drafts, images, diagrams, reviews, approvals |

## Versions

- `format` (now 2) is in every entry and in the authenticated data of every block. It stands for structure, algorithms and block size together, and is never negotiated inside of a project.
- The **project card** `{projectId, format, owner, sig}` is signed by the owner with the purpose `project-card`. Its form is the same in all future formats. So a client that finds a newer one can say whether the owner confirms it (update the client) or only the server claims it (warning, nothing is written).
- A project keeps its format. A newer one needs a new project, filled by a takeover.
- `rules` in `admin` raises the number of the board rules, now 1. A client that knows fewer still follows members, deletions and removals but shows and writes nothing else. This also holds while a restore is open: such a history can be chosen, but this client does not write its board down. Only deleting the whole project for good is still possible.
- Client and server name the formats they know in the [handshake](#transport-e). Unknown fields in `admin`, unknown kinds of changes and unknown fields are refused, never ignored.

## Algorithms

| Purpose | Algorithm |
|---|---|
| Content | AES-256-GCM, 12 byte random nonce, 16 byte tag appended to the ciphertext |
| Key derivation | HKDF-SHA-256 |
| Key exchange | X25519 and ML-KEM-1024, combined |
| Signatures | Ed25519 and ML-DSA-65, **both** must be valid |
| Hashes | SHA-256, written as 64 lowercase hex digits |

Binary values are Base64 in canonical spelling. Everything else is refused, as are unexpected lengths. Secret keys are stored as seeds: 32 bytes each, 64 for ML-KEM.

## Byte encoding

Everything that is signed, hashed or authenticated is encoded as `encode(purpose, value)`: the text `agentboard/v1/<purpose>`, followed by the value.

| Type | Bytes |
|---|---|
| null, false, true | `00`, `01`, `02` |
| whole number from 0 to 2^53−1 | `03`, 8 bytes big endian |
| text | `04`, length in bytes (4 bytes big endian), UTF-8 |
| bytes | `05`, length, bytes |
| list | `06`, number of items, items |
| object | `07`, number of fields, then key (as text) and value, sorted by UTF-16 code units of the keys |

Depth is limited to 16. Invalid Unicode is refused. A signature for one purpose is never valid for another, because the purpose is part of the bytes.

`hash(purpose, value)` is the SHA-256 of `encode(purpose, value)`.

## Keys

A participant has four public keys: `x25519`, `mlkem1024`, `ed25519`, `mldsa65`. The **key id** is `hash('key-id', {the four keys as Base64})`. People see its first 160 bits as the fingerprint.

**Combining the key exchange:** `HKDF(ikm = X25519 secret ‖ ML-KEM secret, salt = empty, info = "agentboard-kem-v1" ‖ SHA-256(sent X25519 key ‖ ML-KEM ciphertext ‖ recipient X25519 key ‖ recipient ML-KEM key), 32 bytes)`.

**Project key:** 32 random bytes per epoch. For each recipient it is encrypted with the combined secret, purpose `project-key`, authenticated data `{projectId, epoch, recipient}`. The owner always is a recipient. `wrapped-key-hash` covers all of its fields.

## Protection of the owner's keys

The owner's keys are encrypted with a master key of 32 random bytes that is stored nowhere. Any two of password, passkey and recovery phrase give it back. One alone says nothing about it. The code is in `src/e2e/vault.ts`.

```
{number,
 password: {salt, memory, passes, lanes, share},
 passkeys: [{credentialId, name, prfInput, salt, share}],
 phrase: {salt, share},
 keys: {salt, nonce, sealed},
 id, previous, owners}
```

`id` is 16 random bytes in hex, `previous` the ids of all splits before, newest first (at most 1,000), `owners` the key ids of the owner keys inside, the current one first. A split from before these fields existed has none of them and counts as unknown.

Salts, shares and `prfInput` have 32 bytes. `number` counts the splits from 1. There are at most 20 passkeys, or none, and each `credentialId` (16 to 1023 bytes, Base64, not Base64url) occurs once.

**Shares:** Shamir 2 of 3 for each byte over GF(256) with the polynomial x^8+x^4+x^3+x+1. The master key is the value at 0, the shares are the values at 1 (password), 2 (passkey) and 3 (phrase). These positions are part of the program. They are not in the data, and a client must never take them from there. All passkeys protect the same share, each with its own key.

**Protecting a share:** `share XOR HKDF(secret, salt, info = encode('vault-share/<factor>', null))`, where `<factor>` is `password`, `passkey` or `phrase`. The secret always has 32 bytes:

| Factor | Secret |
|---|---|
| Password | Argon2id (version 1.3) over the text in NFKC and UTF-8, with the same `salt`, `memory` in KiB, `passes` and `lanes` |
| Passkey | Result of the WebAuthn extension PRF for `prfInput` |
| Phrase | The 256 bits behind 24 words of the English BIP39 list, not the BIP39 seed. Before that: NFKC, lowercase, one space between words |

A share has no check value on purpose. Every password leads to a possible share, so nobody can test passwords with the database alone. An implementation must not add authentication here, and must not report whether a single factor was right.

**Argon2id:** a client accepts 65,536 to 262,144 KiB, 3 to 10 passes and 1 to 4 lanes, and refuses everything else. New splits use 65,536 KiB, 3 passes and 1 lane.

**Keys:** `sealed` is AES-256-GCM with the key `HKDF(master key, keys.salt, info = encode('vault-keys', null))`.

- Content: the seeds `x25519`, `mlkem1024`, `ed25519`, `mldsa65` of the current key pair, followed by those of up to 99 former ones, 160 bytes each. The client computes the public keys from them.
- Authenticated data, purpose `vault-keys`: `{number, password, passkeys, phrase, salt}` and, if present, `id`, `previous` and `owners`, with all fields as above and `keys.salt` as `salt`. Parts of two splits cannot be mixed, and changing a name needs a new split.

This is the only place that shows whether both factors were right. If it does not open, the reason stays unknown: a wrong factor and a changed vault give the same error. Only the phrase has a checksum of its own, so a typo is reported before anything is derived.

Each split uses a new master key, new shares, salts and a new nonce. A computer that is set up keeps the unwrapped password share, which together with a passkey opens the keys. After a new split that share is worthless.

### Storing the vault on the server

Both endpoints are for a signed-in person only, never for agents. `GET /api/e2e/owner/vault` returns `{vault, signature}`, or `{vault: null}`. `PUT /api/e2e/owner/vault` takes `{vault, signature}`. The signature has the purpose `owner-vault`, covers the whole parsed vault and must be valid for the stored owner keys, so a session alone cannot replace it.

| Case | Answer |
|---|---|
| Number higher than the stored one, or nothing stored yet | 200 |
| Exactly the stored vault again, for example after a lost answer | 200, nothing changes |
| Same or lower number with other content | 409, code `vault_outdated` |
| No owner key on this server yet | 409 |
| Malformed, too large or not signed by the owner | 400 |

The server logs only the number and warns the owner when a vault is replaced. Clients never rely on the server for the number: a computer that is set up keeps its own copy, ignores vaults with a lower number or without a valid signature of the owner, and puts its copy back if the server has an older one. On the first setup, the client saves the vault on its own disk before the server learns the public keys of the owner. Later, the server comes first, so that only one of two computers can win.

After a restored backup two splits can follow the same one, even with the same number. Only descent decides: a split replaces another one if its `previous` contains the id of the other. If neither does, a client keeps both, changes nothing and tells the person. The next split has a number above both and names both in `previous`. If `owners` differ, both have to be opened, and the next split holds all keys.

A new computer knows no owner yet. It opens the vault with two factors, checks the signature with the opened keys, and keeps nothing until the person has compared the fingerprint of the owner.

## Blocks

`{id, data}`: `id` is 32 random bytes in hex and never used twice in a project, not even after a removal. `data` always has 8,220 bytes: nonce (12), ciphertext, tag (16).

- Content before the encryption: length (4 bytes big endian), up to 8,188 bytes, then zeros up to 8,192. Anything else than zeros there is refused.
- Key: `HKDF(project key of the epoch, salt = id, info = encode('block-key', null))`, so each block has its own.
- Authenticated data, purpose `block`: `{format, projectId, epoch, id}`. A block cannot be moved to another project, epoch or id.
- `block-hash` is the hash of `data` as bytes. The entry signs it.

An entry has 0, 2, 4, 8, 16, 32, 64 or 128 blocks, beyond that a multiple of 128, and 8,192 at most. The rest is filled with empty blocks that look like all others. A block that no change names has to be empty: nobody would remove what is in it. No blocks are only allowed together with `admin`.

**Block size:** measured with real boards. 4 KiB would need almost twice as many hashes for images, 16 KiB would almost double what small changes take. With 8 KiB, an entry with one small change has about 16 KiB.

### What is inside

The first blocks are the **head**: number of head blocks (2 bytes big endian), then JSON `{changes: [{kind, objectId, parentId?, refers?, content?, file?}]}`. `content` and `file` are places `{blocks: [positions in the entry], length}`. The content of a change is JSON with its values and texts, a file is the bytes of the HTML or image. Each position is used once at most and never belongs to the head. So nobody can tie the content of a foreign ticket to an own one.

Once content blocks are removed, the head still says that something was there, but nothing about what: it has no hash of any plaintext.

The board rules are checked by clients only. An entry that is signed correctly but cannot be opened, is malformed or breaks a rule **does not count**: it stays in the chain, changes nothing except what `admin` says, and clients name it with its author. It counts as a whole or not at all. Fields that this document does not name are refused at every level. A file is only read when it is shown: if it is not what the entry says, the entry still counts and the file is shown as damaged.

| Kind | Who | Content |
|---|---|---|
| `project.create`, `project.update` | owner, members | `columns` (ids), `name`, `description`, `column:<id>` (title), `instruction:<id>` (what agents do there) |
| `ticket.create`, `ticket.update` | owner, members | `title`, `description`, `blockedReason`, `column`, `priority`, `workType`, `group`, `assignee`, `dependsOn` |
| `ticket.delete` | owner, members | |
| `ticket.restore` | owner | |
| `ticket.purge` | owner | `refers` to the deletion. Only together with `admin.remove` |
| `comment.create` | owner, members | `body` |
| `draft.save` | owner, members | `title`, file: HTML. A new version |
| `draft.screenshot` | owner, members | `draft` (id of the draft), `info` (JSON text `{width, height, theme}`), file: PNG. At most 16 for each version |
| `draft.review` | owner, members | `review` (JSON text `{status, findings, screenshotIds}`), for the latest version |
| `draft.approve` | owner | for the latest version, once. The approval of the person |
| `diagram.save` | owner, members | `title`, `diagram` (JSON text `{lanes, nodes, flows}`). A new version |
| `diagram.delete` | owner, members | for the latest version, removes all of them from the board |
| `state.project`, `state.ticket` | owner | see [The board written down](#the-board-written-down) |

- Ids of tickets and everything in them match `[a-z0-9-]{8,64}`, those of columns `[a-z0-9][a-z0-9_-]{0,31}`. The former are never used twice, not even after a removal. Comments, drafts, screenshots and diagrams have the ticket as `parentId`.
- `refers` is number and hash of the entry that saved the version or deleted the ticket. So a review, an approval or a removal is for exactly what was looked at.
- One entry saves at most one version of the same draft or diagram. All of them are hidden, restored and removed for good together with their ticket. The content of a deleted diagram stays until then.
- A ticket with unfinished dependencies may only be in a waiting column: those in front of `in_progress`, or the first one if there is no such column. That is checked when the ticket moves or gets a dependency. If a finished dependency is reopened later, the ticket stays where it is, as in readable projects.
- Largest content in bytes: HTML 512 KiB, PNG 6 MiB, `diagram` 256 KiB, `review` 64 KiB, `title` of a draft or diagram and `info` 1 KiB. Texts have no limit of their own, but one entry has 64 MiB at most, and the client refuses more than 12 MB of text in one call.

### New owner keys

New factors, a new master key and new owner keys come together. The vault then holds the former keys after the current ones, newest first. They only open old project keys and never sign.

`GET /api/e2e/owner` returns `{keys, line}`. The line `{former, sig}` lists the former public keys, newest first. Its signature by the **new** key, purpose `owner-line`, covers `{owner, former}` as key ids. So it only counts for somebody who has confirmed the new key. Without former keys there is no line.

If the owner was removed on the server (`forget-owner`), the next first owner also deletes a stored project directory that is signed neither by the new key nor by one of its line.

`PUT /api/e2e/owner/change` needs the admin key and takes `{keys, line, approval, vault, signature}`. `approval` is a signature of the old key over the same value with purpose `owner-change`. It only keeps the admin key alone from exchanging the owner on the server; no client relies on it. After a restore, `PUT /api/e2e/owner` needs the same `approval` by the stored key if the keys differ from it. `former` has to end with the owner and line the server knows. Keys, line and vault are replaced in one transaction. The same request again changes nothing.

A person confirms the fingerprint on each client: with two new factors on a computer of the owner, with `replace-owner` for an agent, or with `pair` if its access has ended. A code for other owner keys is refused without a terminal, because anybody can sign a line that names the known key as a former one. A computer of the owner then gets a new key pair, also the one where the change was made: its folder and two old factors were enough to open the old pair. The old pairs stay in the lists as members until the owner leaves them out. The server also refuses writes with 409 and the code `owner_changed`: with an earlier owner key, and in projects that were not changed yet.

## Chain

Each entry: `{format, projectId, seq, prev, epoch, time, operationId, author, blocks: [{id, hash}], admin?, sig}`

- `seq` starts at 1, `prev` is the `entry-hash` of the entry before, empty for the first. The hash is over `{entry, sig}`, with the entry without its signature. Two contents therefore always give two chains.
- Signature, purpose `entry`: all fields except `sig`, exactly as they are. Fields that are missing do not exist in the signed bytes either.
- `operationId` is a UUID and identifies one attempt. That of an agent is a version 7 and contains the time it was made, which `time` shows as well. A repeated request is executed once.
- `time` is in milliseconds. The server refuses a difference of more than five minutes.

### Decisions the server carries out: `admin`

`admin` counts by itself, whatever the blocks say, so that server and clients always agree. Only the owner may use it, except for marking the project as deleted.

| Field | Content |
|---|---|
| `card` | the project card, in the first entry and with new owner keys |
| `access` | `{members, keys, removed}`, see [Members](#members) |
| `remove` | `{blocks, rejected}`: blocks to remove for good, and the numbers of the entries that did not count until then |
| `project` | `{step: delete}`, `{step: restore}` or `{step: purge, refers}` with number and hash of the deletion |
| `takeover` | `{step: start, source}`, `{step: release}`, `{step: reject}` or `{step: delete-source, source}` |
| `owner` | `true`: new owner keys, see [Change of the owner](#change-of-the-owner) |
| `close` | `{number, set, dropped, lost}`, see [Restoring a backup](#restoring-a-backup) |
| `lostEpochs` | epochs whose project key is gone everywhere, only with `owner` or `close` |
| `rules` | the number of the board rules from the next entry on. A client that knows fewer writes nothing any more from this entry on |

Each is an entry of its own. Together may appear: `card` and `access` with `takeover: start` in the first entry; `owner` with `card`, `access`, `lostEpochs` and `remove`; `close` with `access`, `lostEpochs`, `remove` and `project: purge`. Blocks are only allowed with the first entry, `remove`, `close`, and with `owner` if it has `lostEpochs`.

### Members

`access` replaces the list of members and holds from this entry on:

- `members`: `{agentId, name, keys, computer?}`. `computer: true` marks a computer of the owner; for agents the field does not exist. A computer signs content like a member and cannot get tickets.
- `keys` maps `<epoch>/<key id>` to the `wrapped-key-hash` of the project key for this recipient. Everyone in the list and the owner must get the current one. New members get the older ones as well, except for lost epochs.
- `removed` names who is no member any more. Their assignments end. Nobody may disappear without being named, except in a closing entry: whoever was only not set up again keeps the tickets.
- Removing a key pair needs the next epoch, so that whoever left does not know the current key.

### Removing for good

The owner deletes a ticket for good with `ticket.purge` and `admin.remove`. `blocks` names all content blocks of the ticket: from the whole chain, from boards written down, from entries that do not count and from other histories. For other histories the client only believes entries signed by the owner or a member there, and never lets them name blocks of its own history: otherwise the server could have other tickets removed. A copy that does not have such another history accepts these ids unseen. The server deletes exactly these, in the same transaction, and cleans the file. A removed id is never accepted again. Heads stay, except those of entries that do not count. The server only knows the first block of a head. A client that still has the entry refuses an order that names any other block than one with content, keeps its copy and reports an alarm.

Whether an entry counts can depend on content that is gone now. So `rejected` holds the verdict of the owner on all entries since the last border. The **border** is the entry before the last removal, or the last board that was written down. Up to there nobody judges again: what is listed is skipped, everything else is applied, change by change, as far as its target is still there. An entry whose parts cannot be read at all never counts. After every removal each client computes the board again as a new computer would, so all come to the same result.

`project: purge` removes all blocks and all project keys. The signed entries stay, so that the chain can be checked. After that only `owner` with `card`, `close`, `takeover: reject` and `takeover: delete-source` are accepted, alone and without blocks, keys or a new epoch.

### Change of the owner

One entry with `admin.owner`, signed by the new key, moves a project to it. The epoch rises by one, and `access` wraps the project keys of **all** epochs for the new key. If some are gone everywhere, `lostEpochs` names exactly those, `remove` all blocks of these epochs, and the board is written down again. `seq` and `prev` name the last entry of the old key that still counts.

Whoever has the old key can also sign removals, and a server that was taken over delivers them. So neither clients nor server carry them out while the project still belongs to an earlier key. The owner sees what this computer still has, and only the change of the project removes it. Members marked as `computer` are never taken over into the new list, and this entry is refused if it lists one of their old keys: every computer has a new key and joins with that.

From this entry on, the old key signs nothing any more; before it, its entries stay valid. The new key must come later in the confirmed line than the one before. It may skip keys. An unknown key is never accepted, whatever the old one has signed. The change is also possible in deleted projects and during a takeover. Until then a project is read-only for everyone who has confirmed the new key, because its history may be forged.

### The board written down

After a loss nobody can say for sure any more which entries counted. So `close`, and `owner` with `lostEpochs`, contain the whole board, once: a change `state.project` with `columns`, `texts` and all ids ever used, then `state.ticket` for each ticket, also deleted ones, with its values, texts, comments, versions and history. Each ticket has blocks of its own, so that it can still be removed for good alone. All of it has to fit into one entry. So an entry does not count that adds content to a board which then needs more than 7,680 blocks, and beyond 7,936 blocks nothing counts any more that makes it larger. Everybody estimates that in the same way (`src/e2e/size.ts`). Until then, moving, assigning and deleting stays possible, and removing for good makes room again. Files are not copied: their blocks stay where they are, named with entry and epoch.

- From here on every client continues with this board. Earlier entries stay readable as history and never determine the board again.
- It names its own project and has to follow the board rules, also inside of every ticket. No id may be there twice, and all of them count as used. If it does not, clients show the state before it and ask the owner to write it down again.
- For every ticket this entry is its present version. An older `expected_version` is refused with the present state.

## Takeover

Copies the current state of a readable project into a new encrypted one. Whether it is running, released or rejected follows from this chain only. The server derives the write protection of the readable project from it.

- The first entry has `takeover: {step: start, source}` in `admin`, with the id of the readable project. At most one takeover of a project is running or released.
- Until the end, only the owner writes. What these entries contain counts all at once with the release, in the order: tickets, comments, versions of drafts and diagrams, screenshots, deletions. Each of them has a number `order`, its place in the readable project, except deletions. Once a backup was restored in between, nothing can be added any more.
- To the server all entries of a takeover look the same: everything is spread in random order over entries with the same number of blocks, the first one included. Only if something larger was added before the readable project was locked can later ones have more. It learns the total size, but not how many tickets there are or which are large.
- `release` and `reject` are entries of their own. A rejection counts as the deletion of the project and cannot be undone; `project: purge` refers to it.
- `delete-source` deletes the readable project for good, comes after the release and exists at most once. The server accepts it only as `submission` of `DELETE /api/e2e/takeovers/<old id>` with `X-Admin-Key` and the new id as `project_id`, and deletes in the same transaction. Repeating the request adds nothing. If the readable project exists again after a backup was restored, the same request without `submission` deletes it. It then needs `head`, the hash of the last entry of the encrypted project that was compared; if that has changed, the answer is 409. If something was saved from the readable project before, the request also has `saved: {id, head}`: the encrypted project it was saved in, and the hash of the last entry with which it was checked. The server compares it in the same transaction as the deletion. If it has changed, the answer is 409 with the code `saved_copy_changed`, nothing is deleted, and the client checks the saved project again. If the readable project is already gone, it is not compared.
- After that the project directory lists the old id as `deleted`, without its name.
- Before every deletion of the readable project, the client compares it with the state of the chain at `takeover.release`. The owner decides about everything new, changed or no longer comparable (its ticket or the whole project was removed for good). What is saved goes into an ordinary new project, whose ids follow from the content, so that a repeated attempt adds nothing. A saved copy counts as complete only if its first entry has the intended name, description and columns with their instructions, and every item was written exactly as intended. If something of it was deleted for good, a new copy is begun.
- Before a rejected takeover is removed for good, the client compares it with the old project. Every history is compared with the ids of its own first entry. A difference is no loss only if the history of the old ticket begins with the copied one and its next change of the same field replaced exactly the copied value. The time of creation never changes, so another one always counts. An earlier version of a draft or process diagram is compared with the same version of the old project (`GET /api/e2e/takeovers/<old id>/versions/<draft or diagram id>/<version>`).
- Of drafts and diagrams only the latest version is copied, as version 1. A review or approval of the readable project becomes part of `origin` and never a `draft.review` or `draft.approve`, which are refused until the end.
- Before the release the client reads both projects again and compares texts, values, relations and the bytes of every file.
- Taken over tickets can be outside of the waiting columns although they depend on unfinished ones, because readable projects allow that.
- Columns get new ids, because the old ones were made from their titles. So no column is called `in_progress` there, and only the first one is a waiting column. Their titles and instructions are copied.

Each created object has the encrypted text `origin`, a JSON object. That of the project also names `comments` (ids seen before the start) and `blocks` (blocks of every entry with content, calculated before the first one). It is a statement of the owner, not of the original authors:

- project: `id`, `seed`, `tickets` and `attachments` (ids seen before the start; the latter can be missing in older takeovers), `groups` (who keeps a group several agents had claimed)
- ticket: `id`, `author`, `createdAt`, `updatedAt`, `assignee` (`{id, name, kept}`), `deletion` (`{time, author, column, dependsOn, neededBy}`). References are `{id}` with the new id, or `{project, ticket}` with the original ones if the other ticket was not taken over
- comment and screenshot: `id`, `author`, `createdAt`
- draft: `id`, `version`, `author`, `createdAt`, `approvedAt`, `review` (`{status, findings, author, createdAt, screenshotIds}` with new screenshot ids, or `null`)
- diagram: `id`, `version`, `author`, `createdAt`, `nodes` (short id by node) and `flows` (`[from, to, short id]`), so that S1 and F1 stay the same

A ticket that was changed before also has the encrypted text `history`, a JSON array with the oldest change first: `{author, time, field, before, after}`. `author` is a name, or null for a person. Agents and columns appear by name, taken over tickets by their new id. Like `origin` it is a statement of the owner that nobody else signed, and only allowed in a takeover. Clients mark each of these changes as taken over.

`origin` exists exactly in what a takeover brought; that of a draft, screenshot or diagram can have up to 128 KiB. A client shows it outside of the content, so that typed text cannot look like it.

New ids are the first 16 bytes of `HMAC-SHA-256(seed, "<ticket|comment|column|draft|screenshot|diagram>:<old id>")`, written as UUID version 4. Column ids are `c` and the first 24 hex digits. `seed` is 32 random bytes in hex. A repeated run therefore finds what it has written, and the server cannot connect old and new ids.

## Restoring a backup

`npm run keys -- after-restore` gives the server a new random id of its data (`data_set`), ends every access of people, agents and computers, and marks all encrypted projects as open. An open project refuses every entry (409, code `restore_open`) except `owner` and `close`.

**Bringing back.** Clients send what they have to `POST /api/e2e/restore/projects/:id/entries` as `{entries: [{entry, blocks}], keys}`, in any order and more than once, with `null` for blocks they do not have. The answer names the blocks the server still wants (`wanted`), at most 10 000 in the order of their ids. With `more: true`, the client sends the last of them as `wantedAfter` and gets the next ones. The server adds what continues its chain by the usual rules, without a limit of time, and keeps every other entry aside. Where two different entries would fit, it stops, and also at the end of a project that already had such an entry aside when the backup was made. An entry with the `operationId` of an earlier one never fits. If one of two arrives first, it is added, and the other one is found aside. From an agent it refuses entries that break the rules (their number is `refused` in the answer). What cannot be checked, because something before it is missing, is only kept while a restore is open, up to 20 entries for each agent and project. If the missing entry arrives, they are judged again; the closing entry deletes the rest. An agent can have 20 histories, 10 000 entries and 131 072 blocks aside for each project, counting for whoever sent them, not for the author they name. More is an error, and nothing of that request is kept. Judging a new entry can mean checking earlier ones again, for an agent at most 5000 in a minute (code `too_fast`), apart from the first request in it. That counts for whoever has sent the entry, not for somebody who later brings what was missing before it. Removed blocks are never stored again, whichever history counts.

A closing entry with the current `set` that comes back this way ends the restore as soon as no block and no project key is missing that it does not give up. What followed it is still added until somebody writes, but only once it is complete. A missing key of a member comes back with the own copy of that member. Blocks in a backup that do not match their signed hash count as missing, and so do those whose record is gone: the signed entries say which ones there are.

**Choosing.** `PUT /restore/projects/:id/choice` takes `{hash, set, head}`: the last entry of the history that goes on, and the id of the data and the head the owner has looked at. All three are needed. If one of them has changed since, the answer is 409. A repeated request changes nothing. The choice never ends the restore, not even if the chosen history has a closing entry for this data: the owner always signs a new one. If the project was removed for good in any history, only a closing entry that does the same is accepted. It also brings back a project that the backup does not have and that has several beginnings.

**Check access.** The owner can give an agent check access to single projects (`PUT /restore/checks/:agentId`). The agent then gets the signed entries (`GET /restore/projects/:id/chain`) and may deliver, but it gets no blocks and no project keys, and cannot write. This access ends with the next list of members after the closing entry that leaves the agent out.

**Closing entry.** `admin.close` with `access` and a new epoch. Its blocks are [the board written down](#the-board-written-down), with what this computer still knows.

```
close: {number, set, dropped: [{number, hash, common: {seq, hash}}], lost: [block id]}
```

- The history that goes on is the one the entry continues. `number` is higher than every closing number in it and in `dropped`. `set` is the current id of the data.
- `lost` names the content blocks that are missing everywhere. They may come back later if they match the signed hash. A client asks for a lost file again, once, after somebody wanted to see it. The server accepts exactly what is missing. Blocks that another history has removed for good are not lost, they belong in `remove`. `remove` can name blocks that only another history has, but none the server has never heard of. Values that are gone are not asked for: the board keeps the last known one, or the default.
- If the head of an entry is missing everywhere, or the project key of an epoch (`lostEpochs`), all blocks of these entries are in `remove`. Nobody could say later to which ticket they belong. What this computer still has of them is in the new board. If the server has no key of an epoch for the owner any more, but this computer can still open one the owner has signed (also with a former owner key), the epoch is not lost: the entry wraps that key again for the owner and every member, and `lostEpochs` leaves it out. The server accepts exactly the missing epochs that do not come back this way. Of all keys of an epoch an owner has ever signed in this history, the first one that opens content of the epoch counts, not the one signed last: whoever had stolen earlier owner keys could have signed a wrong one, and could also have written an entry with it. If the first one is another than the one signed now, it is wrapped again. A key nobody has signed never counts, whatever it opens. If an earlier signed one for this client was not delivered and some content does not open with the known one, the client asks before it signs. The client signs nothing if a ticket or text it could just read would be missing there. If an earlier removal named part of a head, a client that receives it together with the closing entry follows the closing entry and removes the rest as well.
- `dropped` names every known closing entry of other histories with the last entry both share. The server refuses a closing entry that leaves out one the current owner key has signed, or whose shared entry is not in its chain. If the entries before one are missing, nobody knows the shared entry. Then it is named with the first entry of the project: no client that shares more follows this, it reports an alarm and brings what it has. If the owner goes back to a common entry, it names those of all histories. A history with another beginning has nothing in common that could be named; its closing entries only use up their numbers.
- Removals of other histories stay in force: these tickets are not in the new board, and `remove` names their blocks in all histories. If the project was removed for good in another history, the entry has `project: purge` and no blocks.
- A takeover that still runs becomes `interrupted` and can only be rejected; the entry then has no blocks. If `dropped` is not empty or the project was removed for good, the entry itself rejects it.
- If the takeover was released in another history but not in this one, or a rejected takeover is to be removed for good, the client first compares the new project with the readable one and names what only the new one has. The owner confirms exactly this list.

**When a client follows.** Its copy has entries the server lacks. It puts them aside and follows only if the chain of the server has a closing entry with a higher number than all it knows, also from histories that were given up before, and

- it knows no other closing entry behind the common one, and the first entry of the server there (apart from a change of the owner) is a closing entry, or
- each closing entry it knows there is named in `dropped` with its number and this common entry.

Otherwise it reports an alarm and writes nothing.

**Decisions of a former owner key.** While a project still belongs to a former key, whoever has that key could have written its deletions for good and its closing entries. A forged closing entry would make every client put its changes aside. So the client of the owner finds both in the checked chain, whatever the server says, and the owner confirms each of them by its entry hash before the change to the new key, also if no restore is open. Server and clients keep deleted content until then. If the owner refuses one, the project goes on from the entry before it, and the rest stays aside. Of several, the owner can accept those up to any one of them. A client with check access removes what the checked history of the server deletes for good, because that history ends with the current owner.

**What the server keeps back.** Before the owner decides, the client compares the answers of the server with its own copy: entries, also those put aside, blocks and project keys. If something is not there although it was delivered, and was not deleted for good, the client shows it and signs neither a choice nor a closing entry. A block counts as there if it matches the signed hash. Nothing the copy has is offered as lost. A copy that cannot be checked itself proves nothing here. Kept project keys are always used for reading, but before the closing entry the server has to send every key that is not given up. What is brought into a new project, and the comparison of a rejected takeover, include the own copy.

**Agents.** `agent-unblock` is the signature of the owner over `{agentId, agent, blockedAt}`, after comparing the fingerprint of an agent whose own computer was restored. `access-restart` is the signature of that agent over `{agentId, apiKey, time}`, for a new access value.

**What cannot be checked.** If the first entry is gone, there is no closing entry. The owner can record that in the project directory. What can still be decrypted is shown as unchecked, and the owner can copy it into a new project under the own signature.

## Project directory

`{directory: {v: 1, owner, version, projects, names?}, signature}`, signed by the owner with the purpose `project-directory`. `owner` is the key id of the owner, `projects` maps each project id to `encrypted`, `plain` or `deleted`, at most 10,000. `deleted` is a readable project that was removed for good after its takeover: without a name, and without saying where work goes on. Clients then forget what they still have of it. `names` maps ids of `plain` projects to the name (up to 1,000 characters) under which the owner allowed them. Encrypted projects are never named there.

- `decided` exists only if the owner has decided something after a restore: it maps an id to `{as, of}`. `uncheckable` (`of: null`): nothing waits for this project any more. `givenUp`: the same, and the write protection of the readable project `of` ends. `target`: this readable project was released twice, and `of` is the encrypted one it points to. A decision is never taken back, with two exceptions: `uncheckable` can become `givenUp`, and another `target` can be chosen if the readable project again has several released ones. Clients and server refuse a directory of the same owner key without it. Decisions signed with a former key do not count any more, neither for clients nor for the server, and have to be made again. Until then, a readable project that was given back that way is write-protected again, and one that was released twice names both projects.
- `GET /api/e2e/directory` for every signed-in agent and person, `PUT` for a person. A version of the same owner key that is not higher is refused (409, code `directory_outdated`), and so is a directory in which an encrypted or deleted project is missing or has another mode.
- The client of the owner adds every encrypted project by itself. A readable one is added only after a person has confirmed it (`allow-plain`), and can be taken out again.
- Every client keeps the newest directory it has seen. An agent refuses an older one, another one with the same number, a missing one if it knew one, one without the signature of the owner, and one that no longer names a project as encrypted. Then it writes nothing to readable projects. The owner's client signs a new version instead.
- After a change of the owner's keys the directory is signed again with the new ones, and its numbers start again at 1. Until then nothing may be written to readable projects. From a directory signed with former keys clients keep only `encrypted` and `deleted`. No `plain` and no name counts any more, also not what a computer had stored before the change: a thief with the old key could have signed it. The computer that signs first shows the owner once what was `plain`, with all names, and the owner confirms what shall go on (page of the owner keys, or `allow-plain`). Until then agents write nothing there, except to projects they created or a person allowed on their computer.
- A client that has never seen a directory cannot notice that the first one is old.

An agent writes to a readable project only if the directory lists it as `plain`, the agent created it itself, or a person allowed it on this computer. Projects with a local chain or listed as `encrypted` always count as encrypted.

Each client also remembers the name under which such a project was allowed: the one the owner signed, the one a person confirmed or the agent chose here, or else the first one it saw. Once the server has shown another name, nothing is written there until a person confirms the new one with `allow-plain`, even if the server takes it back. A new name the agent has sent itself is allowed as well until the answer has arrived, and no longer if the server refuses it. If the list lacks an encrypted project the agent belongs to according to its own chain, `list_projects` names it with an error.

## Operations in readable projects

They go through `/e` to `POST /api/batch`. Besides `op` and `args`, an entry can have `operation_id` (UUID version 7, so it contains its time) and, for a new project, ticket or comment, `object_id` (UUID version 4). Both are made by the client.

- The server stores the operation id, `op`, the id and version of the object and the time in the same transaction as the change, for each agent and without content. A failed operation leaves no note.
- `data_set` is the id of the server's data when the operation began. An entry with `operation_id` needs it. After a restore an operation with another one is refused with the code `data_set_changed`, so that nothing deleted is created again.
- A repetition changes nothing. Its result has `repeated: true` and the current state.
- The note holds the project, the ticket and a SHA-256 hash of `operation_id` and `args`. A repetition reads the current state from there. Another request with the same id is refused, and each repetition is in the audit log as `REPEAT`.
- An `object_id` that the signed project directory lists as an encrypted project is refused, also if the server has lost that project. If a readable project already has such an id, the encrypted one can come back once a person has removed the readable one for good. The server never does that by itself.
- After seven days the note is deleted. Older operations are refused with the code `operation_expired`, and `object` says what became of `object_id`: `live`, `deleted`, `purged` or `unknown`. The client reads what is live, does not create again what was deleted, and sends again what is unknown.
- The client saves the ids before it sends them and removes them after the answer. If the answer was lost, the same call gets the same ids, also after a restart. It is recognised by a hash of its arguments. The same holds if the agent gives up and cancels its call: from then on the call counts as unanswered, even while it still runs, and begins nothing new. Two calls at the same time without that stay two.
- If the earlier call had been carried out, the result has `repeated: true` and a `note` that nothing was done now. The next same call is a new one. A call that only sets a state counts as the same for ten minutes, one that adds something without a limit.
- Encrypted projects use the same memory with one operation id for each entry, and each write call is one entry. After a lost answer the client looks for its operation id in the chain. It does the same after a refusal and after a confirmation of another entry, because the server could lie. An entry signed with a former key of the same agent counts as well. The local board names each request itself (`request_id`): for a new ticket, comment or project that is the operation id, and for a project its id as well. If it finds nothing and was not refused, or cannot look, it says that the change may have been saved.
- A call of an agent has 20 seconds in total for further attempts, whatever took the time, because many agents give up after 60. The first attempt is always made.
- Drafts, screenshots and process diagrams get their ids from the server. For them, a repetition after seven days is a new operation.

`GET /api/e2e/events?before=<number>` returns the newest 100 events of readable projects, so that `watch` can load what it missed.

## Pairing

The code is `ab1.` plus Base64url of `[server, serverKey, owner, pairingId, secret]`. `serverKey` is the key id of the server; the client talks to no other one. The code is valid once, for ten minutes.

1. The agent sends its public keys, `pairing-commitment` over `{pairingId, agent, nonce}` and an HMAC with the secret of the code (`pairing-proof`). It also sends the host name of its computer, so that the owner sees which one asks. The server can read that name, and so can whoever has the pairing id, until the pairing is deleted.
2. The client of the owner checks the proof and answers with its own nonce.
3. The agent reveals its nonce, and the owner checks it against the commitment.
4. Both show six digits from `pairing-number` over the pairing id, both keys and both nonces: the first 6 bytes of the hash modulo 1,000,000.
5. After the person has compared them, the owner signs the list of members and `pairing-approval` over `{pairingId, agent, agentId, name}`. If the agent existed before, its key is replaced in every project where it is a member. If a project cannot be read, neither the code nor the approval is given. In projects that wait for a restore, the closing entry replaces the key.
6. The agent checks this signature and gets its API key and first access value for a signature over `{pairingId, time}` (`pairing-claim`). It can repeat this until it has signed in, each time with a later `time`; an earlier one is refused (code `claim_outdated`).

The agent takes the owner from the code, never from the server.

The computer that approved an agent remembers its key, so that it can become a member of a new project. This ends when the key was in the list of members of any project and is in none now, because another computer has removed the agent. If only this computer has removed it from single projects, it notes the hashes of those entries and still remembers the key. An agent that was never in a project leaves no such trace: other computers do not know it, and it can only be removed where it was approved. Without a project it can read nothing encrypted.

## Transport `/e`

A second encryption inside TLS, for servers behind a CDN or a company proxy. The server opens it, executes the request like any other and seals the answer.

**Handshake:** `POST /e/handshake`

1. The client sends `{v: 2, keys: {x25519, mlkem1024}, random, formats}` with a key pair for this connection only, 32 random bytes and the formats of encrypted projects it knows.
2. The server answers `{sessionId, server, sent, random, formats, sig}`: its four public keys, the encapsulated secret and a signature with purpose `handshake` over the transcript.
3. The client compares the key id of `server` with the one it was set up with and checks both signatures. If either fails, it stops. It never tries another way.
4. Without a common format there is no session, and the client says who has to be updated. The server refuses another `v` with status 426 and the code `client_outdated` or `server_outdated`.

The message of the client can have the fields `time`, in milliseconds since 1970, and `proof`: HMAC-SHA256 in hex over the 32 bytes of `hash('handshake-proof', {keys, random, formats, time})`. Its key is the SHA-256 of a credential: the API key of an agent, the session of the owner or the pairing id. It only decides about limits: 120 connections per minute for each credential instead of the shared limits for strangers, and a separate share of the open ones. The server tries all valid credentials, so the message does not name one. Whoever ends TLS could send it again, but only gets a connection without any rights, and it does not count for the credential: each `proof` is accepted once, and `time` may differ from the clock of the server by 5 minutes at most and must not be before its start. A missing, wrong, repeated or outdated `proof` is no error, the client then shares the limits of strangers. So does a client with a wrong clock. If too many connections are open, the oldest of the credential or address with the most ends.

The transcript is `hash('handshake-transcript', {v, algorithms, client, clientRandom, clientFormats, sessionId, server, sent, serverRandom, serverFormats})`. `algorithms` is the text `x25519+mlkem1024/ed25519+mldsa65/hkdf-sha256/aes-256-gcm`, `server` the key id.

**Keys:** one for each direction and channel, derived from the combined secret with purpose `transport/<to-server|to-client>/<request|live>` and the 32 bytes of the transcript. They exist in memory only and end after one hour.

**Message:** `n` and `re` (8 bytes big endian each), then the ciphertext, as `application/octet-stream`. Everything after the handshake is binary.

- `n` counts from 1 for each key. The nonce is `n` as a big endian number of 12 bytes.
- `re` is the number of the request an answer belongs to, 0 on the wire if there is none.
- The content is preceded by its length (4 bytes big endian) and filled with zeros to 1, 4, 16, 64, 256, 1024, 4096 or 16,384 KiB. It is never compressed.
- Authenticated data: purpose `transport`, `{session, direction, channel, n, re}`, with `re: null` if there is none.
- Each number is accepted once and only within 1024 of the highest one.

**Requests:** `POST /e` with the header `Agentboard-Session: <sessionId>` and one message as its body. Inside is `{method, path, headers, body?}`, with paths below `/api/` only and the headers `content-type`, `cookie`, `x-admin-key` and `x-api-key`. The answer contains `{status, headers, body}`.

**Values with bytes:** JSON in which `{"$bytes": length}` stands for bytes, preceded by its length (4 bytes big endian) and followed by all these bytes in the order in which they appear. `body` is always bytes. Entries with their blocks travel the same way inside, with the content type `application/vnd.agentboard.body`; everything else is JSON.

An unknown or expired session is answered with 401, and the client starts a new one. Its request has not been executed, and the server does not wait for its body.

**Before valid credentials** the server takes only messages of up to 64 KiB, larger ones get status 413. A client whose first request in a session is larger sends `{credentials: {<headers>}}` first, with the same headers as the request. The answer has status 204, or 401 if they are not valid. A sign-in has the same effect. Together, unfinished messages without valid credentials may hold 32 MiB, and each may take 30 seconds. Beyond that the server cuts the oldest of the address that has the most.

**Parts:** what does not fit into 16,384 KiB travels in several messages of the same sizes, each with `part: {id, index, count}`. `body` is then up to 16,000,000 bytes of the whole one. `id` is a random UUID, `index` counts from 0.

- A request sends its parts one after the other, each with method, path and headers. The server answers all but the last with status 202 and executes the request after the last. It takes up to 72 MiB and collects only for sessions that have sent valid credentials.
- An answer brings its first part right away, with `status` and `headers`. The client gets each further one with `{rest: {id, index}}`. The server keeps an answer of up to 256 MiB until the last part was fetched. The client accepts at most 24 parts.
- Whatever is unfinished ends after five minutes without a new part, or earlier if all sessions together hold more than 512 MiB; the oldest goes first. An unfinished request changes nothing. An unfinished answer counts as lost, like a broken connection.

**Signing in:** an agent sends `POST /api/e2e/sign-in` as the first request of each session: `{agentId, apiKey, current, next, version, unanswered, signature}`. The signature has the purpose `sign-in` and covers these values together with `transcript` and `session`, which the server takes from its own side.

- `current` and `next` are 32 random bytes. The first `current` comes with the API key at the end of the pairing, with version 1. The server stores hashes only.
- If `current` and `version` match, `next` takes its place and the version rises by 1. The client saves both values before it sends them and the new version before its first request.
- If the answer was lost, the client sends the same two values in a new session and names the earlier ones in `unanswered`. The server accepts this only while nothing else has arrived in the session of the last change, and ends that session.
- In every other case there are probably two copies. The server blocks the agent, ends its sessions and warns the owner (code `agent_blocked`). Without a valid signature nobody can cause that.
- After the owner has approved a key pair, the API key alone is refused everywhere.

**Live messages:** a WebSocket at `/e`, one for each session. Every message of the client is the session id (36 characters) and a message as above, every one of the server only the message. The content is JSON. The first contains `{headers}`. After the server has answered `{"type":"open"}`, both sides exchange the messages of `graphql-transport-ws`. Here `n` must rise by exactly 1. If a message is missing or cannot be opened, or a ping stays without answer, the client connects again and loads what is new. Where WebSockets are blocked it asks regularly through `POST /e`.

## What a client checks

- The owner is the key a person has confirmed here, and before a change the former ones from its line.
- Each entry follows the known end of the chain, and its author was a member at that point.
- Every block matches the signed hash, and is only missing if a decision of the owner covers it.
- Every project key `access` names for the client has arrived.
- All rules of the board, both before writing and after reading. The server cannot check them.
- Drafts, screenshots and diagrams are valid. What is not is shown as an error, never as content.
- New entries are taken over completely or not at all, together with all blocks. The end must be the one the server names. The client remembers that end as soon as the signed entries up to there are checked, also if their blocks are damaged. If another program with the same copy learns of a later end during a request, the client asks again before it warns.
- The server may not fall behind the last entry the client knows, unless a closing entry of the owner explains it.
- Nobody overwrites what they have not read. Every answer that shows a project, ticket, draft or diagram completely has a `version_id`: the number of an entry, `-` and the first 16 hex characters of the SHA-256 of the JSON text `["<entry-hash>","<project|ticket|draft|diagram>","<id>"]`, like `41-1a2b3c4d5e6f7a8b`. For a project or ticket it is the last entry of the chain at that time, for a draft or diagram the one that saved the version. A number alone would name other content after a restored backup, and an entry alone several objects. A call that changes fields or deletes names it as `expected_version`; the counter `version` of drafts and diagrams is only for reading. The client refuses with `version_conflict` and returns the present state if the value is missing, if it does not belong to such an entry and this object, if the entry is older than the one that created the object, or if a later entry has changed one of these fields (except the column, where the last move wins; for a deletion: anything of the ticket, or anything at all in the project; for a column that goes: also its title and instructions). Lists of tickets without descriptions and of drafts without HTML have none. A screenshot, a review and an approval name the `version_id` of the draft version that was looked at, and are refused if the version with this number is another one. All changes of a batch are one entry, so an answer about something that a later step has changed has no `version_id`. This is a rule of the client, not of the format: the entry itself only names its predecessor.

- Nothing is written to a readable project unless the project directory or a person on this computer allows it.

A client cannot notice the loss of entries it has never seen and that nothing refers to.
