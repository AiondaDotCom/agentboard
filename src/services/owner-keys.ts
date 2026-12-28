import type { AgentboardDB } from '../db/database.js';
import { E2eError, type Encodable } from '../e2e/encoding.js';
import { isSigned, keyId, parsePublicKeys, type PublicKeys, type Signature } from '../e2e/keys.js';
import { continuesLine, formerOwners, isOwnerChangeSigned, type OwnerLine } from '../e2e/owner-change.js';
import { parseVault } from '../e2e/vault.js';
import { checked, fieldsOf, type E2eProjectService } from './e2e-projects.js';
import { ConflictError } from './errors.js';
import type { OwnerVaultService } from './owner-vault.js';

/**
 * Exchanges the keys of the owner. The server only keeps up: clients count the
 * new key once a person has confirmed it there, whatever is stored here.
 */
export class OwnerKeyService {
  constructor(
    private readonly db: AgentboardDB,
    private readonly e2e: E2eProjectService,
    private readonly vault: OwnerVaultService,
    private readonly changed: (owner: PublicKeys | null) => void,
  ) {}

  /** Stored owner, former ones and protected keys together, or nothing. Repeating it after a lost answer is fine. */
  change(input: unknown): void {
    const { keys, line, approval, vault: given, signature } = fieldsOf(input);
    const current = this.e2e.requireOwner();
    const owner = checked(() => parsePublicKeys(keys));
    const former = checked(() => formerOwners(owner, line));
    if (keyId(owner) === keyId(current)) {
      this.db.transaction(() => {
        this.vault.replace({ vault: given, signature });
        // Two computers had new keys after the same backup, and the owner has joined both lines
        const before = this.e2e.formerOwners();
        if (former.length > before.length) {
          const end = former.slice(former.length - before.length).map(keyId);
          if (!before.every((known, index) => keyId(known) === end[index])) throw new ConflictError('The former owner keys are not the ones this server knows');
          this.e2e.storeOwner(owner, line as OwnerLine);
        }
      });
      this.e2e.checkAgain();
      return;
    }
    const vault = checked(() => parseVault(given));
    checked(() => {
      if (!isSigned('owner-vault', vault as unknown as Encodable, signature as Signature, owner)) throw new E2eError('The protected keys are not signed by the new owner key');
      if (!isOwnerChangeSigned(approval as Signature, current, owner, former)) throw new E2eError('The change is not signed by the current owner');
    });
    if (!continuesLine(former, current, this.e2e.formerOwners())) throw new ConflictError('The former owner keys are not the ones this server knows');
    this.db.transaction(() => {
      this.e2e.storeOwner(owner, { former, sig: (line as OwnerLine).sig });
      this.vault.store(vault, signature as Signature);
    });
    this.db.scrubIfPending();
    this.changed(owner);
  }

  /** After somebody has stored other keys with a stolen admin key. The computers of the owner still have the right ones. */
  forget(): void {
    this.db.transaction(() => { this.e2e.forgetOwner(); this.vault.forget(); });
    this.changed(null);
  }
}
