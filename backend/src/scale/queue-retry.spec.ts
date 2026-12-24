// P4 ops/integration (2026-12-17): InProcessQueue retry must not
// strand the job when the queue is saturated. The requeue timer
// pumped while the retry still held its `running` slot, so at
// concurrency=1 (or a full queue) pump() started nothing and the
// job sat in pending forever — never retried, never dead-lettered.
import { InProcessQueue } from './queue';

async function until(fn: () => boolean, ms = 3000): Promise<void> {
  const start = Date.now();
  while (!fn() && Date.now() - start < ms) {
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('InProcessQueue retry at saturation (P4)', () => {
  it('concurrency=1: failing job retries to MAX_ATTEMPTS then dead-letters', async () => {
    const q = new InProcessQueue(1, 10, 60_000, 1);
    let calls = 0;
    q.register('t', () => {
      calls++;
      return Promise.reject(new Error('boom'));
    });
    await q.enqueue('t', {});
    await until(() => q.deadLetters().length === 1);
    expect(calls).toBe(3);
    expect(q.deadLetters()).toHaveLength(1);
    expect(q.metricsSnapshot()).toEqual({
      pending: 0,
      running: 0,
      dead_letters: 1,
    });
    await q.close();
  });

  it('concurrency=1: job failing once then succeeding completes, drain resolves', async () => {
    const q = new InProcessQueue(1, 10, 60_000, 1);
    let calls = 0;
    q.register('t', () => {
      calls++;
      if (calls === 1) return Promise.reject(new Error('once'));
      return Promise.resolve();
    });
    await q.enqueue('t', {});
    await Promise.race([
      q.drain(),
      new Promise((_, rej) =>
        setTimeout(() => rej(new Error('drain hung')), 3000),
      ),
    ]);
    expect(calls).toBe(2);
    expect(q.deadLetters()).toHaveLength(0);
    await q.close();
  });
});
