import type { Member } from '../../src/e2e/membership.js';
import { isSigned, keyId, parsePublicKeys, type PublicKeys, type Signature } from '../../src/e2e/keys.js';
import type { Store } from './store.js';

/** What the owner signs once the numbers were the same. */
export interface Approval { readonly pairingId: string; readonly agent: string; readonly agentId: string; readonly name: string }
interface Stored { readonly keys: unknown; readonly approval: Approval; readonly signature: Signature }

const FILE = 'prepared-agents.json';

/**
 * Agents the owner has approved on this computer, also without any project. Their
 * keys are kept here and not asked from the server, because it could answer with
 * others. Another computer of the owner only knows the members of projects.
 */
export class PreparedAgents {
  private checked: Member[] | undefined;

  constructor(private readonly store: Store, private readonly owner: PublicKeys) {}

  list(): Member[] {
    return this.checked ??= this.stored().flatMap(({ keys: given, approval, signature }) => {
      const { pairingId, agent, agentId, name } = approval;
      const keys = parsePublicKeys(given);
      // Ends as well when the owner changes keys: then every agent is approved again
      return keyId(keys) === agent && isSigned('pairing-approval', { pairingId, agent, agentId, name }, signature, this.owner) ? [{ agentId, name, keys }] : [];
    });
  }

  /** Replaces an earlier key pair of the same agent. */
  add(keys: PublicKeys, approval: Approval, signature: Signature): void {
    this.write([...this.others(approval.agentId), { keys, approval, signature }]);
  }

  remove(agentId: string): void {
    this.write(this.others(agentId));
  }

  private write(agents: Stored[]): void {
    this.store.write(FILE, agents);
    this.checked = undefined;
  }

  private others(agentId: string): Stored[] {
    return this.stored().filter(({ approval }) => approval.agentId !== agentId);
  }

  private stored(): Stored[] {
    return (this.store.read(FILE) ?? []) as Stored[];
  }
}
