import { describe, it, expect } from '../testFramework';
import { aiHealth } from '../../src/ai/aiHealth';
import { getClaude } from '../../src/ai/claudeClient';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function registerAiHealthSharedTests() {
  describe('runtime: AI health is shared across processes via the kv store', () => {
    it('a failure recorded in another module instance is visible here, and a later success clears it', async () => {
      if (!getClaude()) return; // not_configured short-circuits before the shared read
      await aiHealth.reset();
      // A second copy of the module has its own local state, like another process
      const path = require.resolve('../../src/ai/aiHealth');
      const saved = require.cache[path];
      delete require.cache[path];
      const other = require('../../src/ai/aiHealth').aiHealth as typeof aiHealth;
      if (saved) require.cache[path] = saved;
      expect(other === aiHealth).toBe(false);

      expect((await aiHealth.status()).availability).toBe('configured');
      other.recordFailure(new Error('upstream exploded'));
      await sleep(100); // the write is fire-and-forget
      const degraded = await aiHealth.status();
      expect(degraded.availability).toBe('degraded');

      await sleep(5);
      other.recordSuccess();
      await sleep(100);
      expect((await aiHealth.status()).availability).toBe('available');
      await aiHealth.reset();
    });

    it('works from local state alone', async () => {
      if (!getClaude()) return;
      await aiHealth.reset();
      aiHealth.recordFailure(new Error('x'));
      expect((await aiHealth.status()).availability).toBe('degraded');
      await aiHealth.reset();
    });
  });
}
