import type { AgentboardDB } from '../db/database.js';
import type { Encodable } from '../e2e/encoding.js';
import { isSigned, type PublicKeys, type Signature } from '../e2e/keys.js';
import { parseVault, type OwnerVault } from '../e2e/vault.js';
import { checked, fieldsOf } from './e2e-projects.js';
import { ConflictError, ValidationError } from './errors.js';

export interface StoredVault { readonly vault: OwnerVault; readonly signature: Signature }

/** Another computer was faster, or this one missed a change. The client loads the current vault first. */
export class OutdatedVaultError extends ConflictError {
  override readonly code = 'vault_outdated';
}

const VAULT_SETTING = 'e2e_owner_vault';

/**
 * Keeps the protected keys of the owner for new computers. The server can open
 * none of it; nothing but the number may appear in logs, events or errors.
 */
export class OwnerVaultService {
  constructor(
    private readonly db: AgentboardDB,
    private readonly requireOwner: () => PublicKeys,
    private readonly stored: (number: number, isReplacement: boolean) => void,
  ) {}

  read(): StoredVault | { readonly vault: null } {
    return this.current() ?? { vault: null };
  }

  /**
   * Replaces everything together or nothing. The owner has to sign it: with a
   * stolen session alone, nobody can lock the owner out of new computers.
   */
  replace(input: unknown): void {
    const owner = this.requireOwner();
    const fields = fieldsOf(input);
    // Also limits the size: the number of passkeys and keys and every length
    const vault = checked(() => parseVault(fields['vault']));
    const signature = fields['signature'] as Signature;
    if (!isSigned('owner-vault', vault as unknown as Encodable, signature, owner)) throw new ValidationError('The protected keys are not signed by the owner');

    const previous = this.store(vault, signature);
    if (previous === 'same') return;
    this.db.scrubIfPending();
    this.stored(vault.number, previous !== undefined);
  }

  forget(): void { this.db.deleteSetting(VAULT_SETTING); }

  /** Without any check of the signature. Returns what was there before. */
  store(vault: OwnerVault, signature: Signature): StoredVault | 'same' | undefined {
    return this.db.transaction(() => {
      const current = this.current();
      // The answer was lost and the client asks again
      if (current !== undefined && JSON.stringify(current.vault) === JSON.stringify(vault)) return 'same';
      if (current !== undefined && (vault.number <= current.vault.number || (current.vault.id !== undefined && vault.previous?.includes(current.vault.id) !== true))) throw new OutdatedVaultError('The protected keys were changed in the meantime');
      const { ed25519, mldsa65 } = signature;
      this.db.setSetting(VAULT_SETTING, JSON.stringify({ vault, signature: { ed25519, mldsa65 } }));
      // A replaced password or phrase must not open what is left in the file
      if (current !== undefined) this.db.setSetting('scrub_pending', '1');
      return current;
    });
  }

  private current(): StoredVault | undefined {
    const stored = this.db.getSetting(VAULT_SETTING);
    return stored === undefined ? undefined : JSON.parse(stored) as StoredVault;
  }
}
