import { expect, it, vi } from 'vitest';
import { hashSecret } from '../../src/credentials.js';
import { AgentboardDB } from '../../src/db/database.js';
import { generateKeyPair } from '../../src/e2e/keys.js';
import { BoardService } from '../../src/services/board.service.js';

it('names what a client can show before it has a connection, as long as it is valid', () => {
  const service = new BoardService(new AgentboardDB(':memory:'));
  const admin = 'a'.repeat(40);
  service.applyEnvironmentKeys({ admin });
  service.e2e.setOwner(generateKeyPair().publicKeys);
  const token = service.signIn(admin) as string;
  const agent = service.createAgent('Hermes');
  const [open, rejected] = ['p'.repeat(32), 'r'.repeat(32)];
  service.e2e.startPairing({ pairingId: open, name: 'Iris' });
  service.e2e.startPairing({ pairingId: rejected, name: 'Zeus' });
  const isListed = (secret: string): boolean => service.credentialHashes().includes(hashSecret(secret));
  expect([token, agent.apiKey, open, rejected].map(isListed)).toEqual([true, true, true, true]);
  service.signOut(token);
  service.e2e.rejectPairing(rejected);
  service.deactivateAgent(agent.id);
  expect([token, agent.apiKey, open, rejected].map(isListed)).toEqual([false, false, true, false]);
  vi.useFakeTimers({ now: Date.now() + 11 * 60_000 });
  expect(isListed(open)).toBe(false);
  vi.useRealTimers();
});
