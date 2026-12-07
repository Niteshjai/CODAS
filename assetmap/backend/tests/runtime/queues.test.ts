import { describe, it, expect } from '../testFramework';
import crypto from 'crypto';
import { getClassifierQueue, getAncestralSearchQueue, closeQueuesForTests, CLASSIFIER_QUEUE_NAME, ANCESTRAL_QUEUE_NAME } from '../../src/workers/queues';

// An API-only process never calls startClassifierWorker()/startAncestralSearchWorker(); the
// producers must still work there (they used to be created only inside the worker starters).
// Jobs are added with a long delay so a real worker running elsewhere never picks them up.
export function registerQueueProducerTests() {
  describe('runtime: queue producers work without a worker in the process', () => {
    it('classifier queue is created lazily and accepts a job', async () => {
      const q = getClassifierQueue();
      expect(q.name).toBe(CLASSIFIER_QUEUE_NAME);
      expect(getClassifierQueue() === q).toBe(true);
      const job = await q.add('analyze', { userId: crypto.randomUUID() }, { delay: 3_600_000 });
      try {
        const found = await q.getJob(job.id!);
        expect(!!found).toBe(true);
        expect(await found!.getState()).toBe('delayed');
      } finally {
        await job.remove().catch(() => {});
      }
    });

    it('ancestral search queue is created lazily and accepts a job', async () => {
      const q = getAncestralSearchQueue();
      expect(q.name).toBe(ANCESTRAL_QUEUE_NAME);
      const job = await q.add('search', { searchId: crypto.randomUUID() }, { delay: 3_600_000 });
      try {
        expect(!!(await q.getJob(job.id!))).toBe(true);
      } finally {
        await job.remove().catch(() => {});
        await closeQueuesForTests();
      }
    });
  });
}
