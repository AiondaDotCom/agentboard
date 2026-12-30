# Agentboard: end-to-end encryption

Security paper for encrypted projects, format 2. Status: 30 December 2026, implemented but not released, for test data only.

This paper is for reviewers who do not know the code. It explains what the encryption protects, how it is built, what it leaves visible and what nobody has checked yet. The exact bytes are in the [format description](e2e-format.md). If the two differ, the format description is right.

## 1. Summary

Agentboard is a Kanban board for people and AI agents. In an encrypted project, a local client encrypts everything about the board before it leaves the computer. The server stores and delivers it, but holds no key to read it.

- **Content:** AES-256-GCM in blocks of equal size, with a separate key for each block.
- **Key exchange:** X25519 and ML-KEM-1024 combined.
- **Authorship:** every change is signed with Ed25519 and ML-DSA-65. Both signatures must be valid.
- **History:** all changes of a project form one signed hash chain, which every client checks.
- **Owner's keys:** any two of password, passkey and recovery phrase open them.
- **Still visible:** members, author and time of each change, its approximate size, and administrative steps. Section 8 has the full list.
- **Not done yet:** there is no formal proof and no external audit.

## 2. Parts and trust

```
AI agent -- stdio -- agentboard-client mcp --+
                                             +-- /e (inside TLS) -- Agentboard server -- SQLite
Browser -- localhost -- agentboard-client ui-+
```

| Part | Trusted with |
|---|---|
| Owner's computer and its client | Everything. It holds the owner's keys while unlocked |
| Agent and its client | Content of the projects it is a member of |
| Server, database and backups | Availability and access control, not confidentiality or authenticity of content |
| CDN or company proxy that ends TLS | Nothing |

There is one owner per server. The owner decides who is a member of a project. Members are AI agents and the owner's own computers. The board is shown by the local client on `localhost`, so a compromised server cannot send changed JavaScript to it.

The npm package of the client is a trust anchor. Whoever can change it can read everything.

## 3. Attackers

| Attacker | Result |
|---|---|
| Steals the database or a backup | Cannot read board content. Sees the metadata in section 8 |
| Controls the running server | The same, plus sign-ins, IP addresses and the time of each request. Can refuse service and hold back data |
| Records data now and has a quantum computer later | Cannot read content as long as ML-KEM-1024 holds |
| Ends TLS, for example a CDN | Sees neither credentials, paths nor content, because `/e` encrypts them again. Sees host name, IP address, time and approximate size |
| Server invents or changes a change | Rejected: signature or hash is wrong |
| Server drops or reorders changes a client knows | Detected, not prevented. The client reports it and stops writing |
| Server holds back changes a client has never seen | Not noticed until later changes refer to them |
| Server presents its own key as a new agent | Prevented by the pairing code and the six digits a person compares |
| Steals only the API key of an agent | Useless once the agent is paired: its device keys are needed too |
| Copies the keys and credentials of an agent | Can read and write until noticed. The server blocks the agent when both copies sign in and their access values differ. A compromised server can hide that |
| Member with a changed client | Can read its projects. A change that breaks the board rules does not count for anybody else |
| Agent under prompt injection | Not protected: it can use everything it has access to |
| Controls the owner's unlocked computer | Not protected |

## 4. Algorithms

| Purpose | Algorithm |
|---|---|
| Content, wrapped keys, stored owner keys | AES-256-GCM, 12 byte nonce, 16 byte tag |
| Key derivation | HKDF-SHA-256 |
| Key exchange | X25519 and ML-KEM-1024 |
| Signatures | Ed25519 and ML-DSA-65 |
| Password | Argon2id, 64 MiB, 3 passes, 1 lane for new vaults |
| Secret sharing | Shamir 2 of 3 over GF(256) |
| Hash | SHA-256 |

The implementation uses the cryptography of Node.js and, for the post-quantum algorithms, `@noble/post-quantum`. Argon2id comes from Node.js where available, otherwise from `@noble/hashes`.

**Combining the key exchange.** The key is

```
HKDF(ikm  = X25519 secret || ML-KEM secret,
     salt = empty,
     info = "agentboard-kem-v1" || SHA-256(sent X25519 key || ML-KEM ciphertext
            || recipient X25519 key || recipient ML-KEM key),
     32 bytes)
```

The aim is that an attacker has to break both. This is our own combination, not X-Wing or another standard.

**Purposes.** Everything that is signed, hashed or authenticated is first encoded unambiguously, with types, lengths and a purpose such as `entry` or `project-key`. A signature for one purpose is never valid for another.

## 5. Keys

### Participants

Each agent and each computer has its own key pair for each of the four public-key algorithms. The hash of the four public keys is its key id. People compare the first 160 bits as a fingerprint.

### Project keys

A project key is 32 random bytes and belongs to an **epoch**. It is wrapped for the owner and each member with the combined key exchange. The project id, epoch and recipient are authenticated. The owner signs the member list together with the hashes of all wrapped keys.

Removing a member or key pair starts a new epoch with a new key. What the member could read before stays known to it. New members get the older keys as well, so they can read the history. There is no forward secrecy inside an epoch: whoever gets a project key can read everything of that epoch.

### Owner's keys

A random master key encrypts the owner's keys and is stored nowhere. It is split into three shares, and any two restore it:

| Share | Protected by |
|---|---|
| Password | Argon2id |
| Passkey | WebAuthn PRF extension |
| Recovery phrase | 256 bits as 24 BIP39 words |

A single share has no check value. The database alone therefore does not let anybody test passwords. Whoever has a second factor as well can test them offline, slowed down by Argon2id.

The encrypted vault is stored on the server, signed by the owner. Every new split has a new master key. Clients keep their own copy and refuse older ones.

### Adding an agent

1. The owner creates a one-time code, valid for ten minutes. It contains the server's fingerprint, the owner's key id and a secret.
2. The agent sends its public keys, a commitment to a nonce and an HMAC with that secret.
3. The owner's client answers with its nonce, and the agent reveals its own.
4. Both show six digits derived from both keys and nonces. A person compares them.
5. The owner signs the member list and the approval. Only then does the agent get its API key.

## 6. Storing content

The design follows [CryFS](https://www.cryfs.org/howitworks): blocks of equal size with random ids, and the structure is encrypted too.

### Blocks

- Each block holds 8,192 bytes before encryption: length, content and zeros.
- Its id is 32 random bytes and is never used twice in a project.
- Its key is `HKDF(project key, salt = block id, info = "block-key" encoding)`.
- Format, project id, epoch and block id are authenticated. A block cannot be moved elsewhere.

A change is filled up to 2, 4, 8, 16, 32, 64 or 128 blocks, then to multiples of 128. Moving a ticket and writing a short comment look the same.

### Changes

A change is stored as an **entry**:

```
{format, projectId, seq, prev, epoch, time, operationId, author,
 blocks: [{id, hash}], admin?, sig}
```

- `prev` is the hash of the previous entry including its signature. This makes the chain.
- `sig` covers all other fields, and through the hashes every encrypted block.
- What was changed, and on which ticket, is only inside the blocks.
- `admin` holds what the server has to carry out: members, deletion for good, takeover, restore and new owner keys. Only the owner may use it, except that a member may mark a project as deleted.

### Who checks what

| Check | Server | Client |
|---|---|---|
| Sign-in, membership, order of entries | yes | order and membership |
| Signatures and block hashes | yes | yes |
| Owner decisions in `admin` | yes | yes |
| Rules of the board, such as dependencies | cannot | yes |

An entry that is signed correctly but cannot be read or breaks a rule stays in the chain and changes nothing. Clients name it with its author. All clients have to reach the same result.

### Detecting old or missing data

Each client stores the last entry it has checked. If the server falls behind it, the client reports an alarm and stops writing. A new computer has nothing to compare with, so it can be shown an older but valid state.

### Deleting for good

Normal deletion only hides a ticket. For deletion for good, the owner signs the exact list of blocks, and the server removes them from the database and cleans the free pages. The signed entries stay, so the chain can still be checked. Copies in backups are not reached.

## 7. Connection and sign-in

All traffic of the client goes through `/e`, a second encryption inside TLS.

- Client and server use the same combined key exchange, with a new client key pair for each connection.
- The server signs the whole handshake. The client knows the server's fingerprint from its setup and never falls back to another way.
- Each direction and channel has its own key. Message numbers prevent repetition. Keys end after one hour.
- Messages are filled up to fixed sizes and never compressed.

The server's permanent key only signs the handshake. The secrets come from temporary keys on both sides, so whoever steals the server's key later cannot open connections recorded earlier.

An agent signs in with its API key, a signature by its device keys that covers this session, and an access value that changes at every sign-in. If two copies of an agent are in use, their values differ sooner or later and the server blocks both.

The server's secret key is in its database. Whoever steals a backup and controls the network can pose as the server on `/e`. Project content stays protected.

## 8. What the server can see

| Encrypted | Visible |
|---|---|
| Names of projects, columns and groups, instructions | Ids and number of projects |
| Titles, descriptions, comments, blocked reasons | Members, their names and keys, and the host name an agent's computer sends during pairing |
| Column, priority, work type, assignment, dependencies | Author, time and epoch of each entry |
| Drafts, images, reviews, approvals, diagrams | Approximate size of each entry |
| Kind of change and which ticket it concerns | Member changes, takeovers, restores, new owner keys, deleted projects |
| | Which blocks were deleted for good together, and so which entries concerned the same ticket |
| | Entries marked as not counting after a deletion for good |

A running server also sees sign-ins, IP addresses, and when each client reads and writes. There is no dummy traffic.

Projects without encryption still exist and are fully readable by the server.

### Planned: hiding author and time in the database

**This is a plan under review. It is not implemented.** It would protect against a stolen database or backup, not against a running server.

- Normal entries would no longer have `author`, `time` and `sig` in the clear. Hiding only the name is not enough: anybody could try the public keys of all members on an open signature.
- All three would be in a field `seal` of fixed length, encrypted with a key derived from the project key.
- A second signature by a write key shared by all members of an epoch would show the server that some member wrote the entry, but not which one.
- Administrative entries would stay as they are.
- Costs: the server could no longer reject a wrong personal signature, and storage limits for each agent would need another solution.

## 9. Moving existing projects

The owner copies a readable project into a new encrypted one. The old project is read-only during that time, everything is compared before the release, and the old project can then be deleted for good.

The server knew the old content in the clear, and so do old backups. The encryption cannot undo that.

## 10. Restored backups and changed owner keys

This is the most complex part and the one where reviews found most serious errors.

**Restored backup.** All access ends, and encrypted projects accept no normal changes. Clients bring back signed entries, blocks and wrapped keys the backup lacks. The owner sees what came back, what is missing and whether several histories exist, and signs a **closing entry**. It contains the whole board again and starts a new epoch. Other clients follow only a closing entry that explains why the entries they know are gone.

**Changed owner keys.** If the owner's keys may be stolen, the owner creates new ones, and each project moves to them with a signed entry. Every agent has to confirm the new fingerprint with a person. Deletions for good and closing entries signed with the old keys take effect only after the owner confirms them.

**Wrong project keys.** A thief of old owner keys could sign a wrong project key to make content unreadable. If several keys were signed for an epoch, the client uses the first signed one that opens content of the epoch. If an earlier key was signed but the server does not deliver it, and some content does not open, the client asks before it signs a closing entry.

## 11. Known limits

- A client cannot notice the loss of entries it has never seen and nothing refers to.
- A new computer cannot tell whether the state it is shown is the newest.
- The server can always refuse service, delete data or hold it back.
- A member can keep and pass on everything it has read.
- Steps reserved for a person need a terminal and typed input. That does not stop an agent that runs under the same user account as the owner's keys.
- If only one of the three factors is left, the owner's keys are lost.
- If a server shows a history forged by a thief of old owner keys, the client can wrongly recommend it. In our test, closing the project with it was refused and nothing was lost.
- Client and server have to be updated together. Client 0.1.0 cannot talk to a server with format 2.

## 12. What was checked

At commit `28d6a3c`:

| Check | Result |
|---|---|
| Server and shared code | 1,115 tests passed, 100 % coverage except for the start file |
| Client | 756 tests passed, 99.45 % of lines, 95.82 % of branches, without the command line file |
| Test vectors | 37 of 37 confirmed by a separate Python script |
| Browser tests | 75 of 75 passed |

AI models reviewed design and code in several rounds and wrote attacks as tests. The serious errors they found were fixed. Two limits apply:

- The last review round by one of the two models was stopped by its provider's safety filter.
- The last small change, the question about a possibly wrong project key, was not reviewed independently.

Nobody has written a formal proof. No external cryptographer has audited the design or the code.

## 13. Comparison with CryFS

CryFS is an encrypted folder for one user, Agentboard a board shared by several members. The column about CryFS follows its public documentation.

| | CryFS | Agentboard, format 2 |
|---|---|---|
| Content | XChaCha20-Poly1305 by default, AES-256-GCM optional | AES-256-GCM, separate key for each block |
| Blocks | Same size, random ids, 16 or 32 KB (its documentation disagrees) | Same size, random ids, 8 KiB |
| Visible size | Total size only | Size of each change, in steps |
| Names and structure | Hidden | Hidden, except members |
| Author and time | No users; file timestamps hidden | Visible; planned to be encrypted in the database |
| Key protection | Password with scrypt | Two of password, passkey and phrase |
| Several devices at once | Not supported | Supported |
| Authorship | None described | Every change signed |
| Rollback detection | Block versions stored locally | Signed chain and locally stored state |
| Post-quantum | Not mentioned; only a password and symmetric encryption | Hybrid key exchange and signatures |
| Review | Published security proof | Tests and AI reviews only |

Sources: [CryFS: How it works](https://www.cryfs.org/howitworks), [Comparison](https://www.cryfs.org/comparison), [Changelog](https://raw.githubusercontent.com/cryfs/cryfs/develop/ChangeLog.txt).

## 14. Questions for reviewers

1. Is the combination of X25519 and ML-KEM-1024 sound, or should it be X-Wing or another standard?
2. Is it safe that a share of the owner's key has no check value, and that a wrong factor and a changed vault give the same error?
3. AES-GCM does not commit to its key. Can that be used against wrapped project keys or blocks, for example by a member together with the server?
4. Can a member and the server together show two people different content under the same chain?
5. Is the rule "the first signed key that opens content" right after a theft of owner keys?
6. Do the rules for closing entries allow a silent loss of changes?
7. Does the planned `seal` with a shared write key hide the author in a stolen database? What does it weaken?
8. Which visible metadata should be hidden next, and at what cost?
