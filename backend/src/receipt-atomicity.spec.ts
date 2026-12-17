// R3 F1a — unit contract of the per-entity receipt mutex
// (receipt-atomicity.ts): one uncontended winner per burst, every
// racer flagged contended, strict serial execution per key, and
// independent keys never block each other.
import { runReceiptSerialized } from './receipt-atomicity';

const tick = () => new Promise((r) => setTimeout(r, 5));

describe('runReceiptSerialized (R3 F1a)', () => {
  it('burst on one key: exactly one uncontended, all run serially', async () => {
    const order: number[] = [];
    let inside = 0;
    let maxInside = 0;
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        runReceiptSerialized(['order:x'], async (contended) => {
          inside += 1;
          maxInside = Math.max(maxInside, inside);
          await tick();
          order.push(i);
          inside -= 1;
          return contended;
        }),
      ),
    );
    expect(results.filter((c) => !c)).toHaveLength(1);
    expect(results.filter((c) => c)).toHaveLength(7);
    expect(maxInside).toBe(1);
    expect(order).toHaveLength(8);
  });

  it('sequential calls are never contended (idempotent contract)', async () => {
    const a = await runReceiptSerialized(['order:y'], (c) =>
      Promise.resolve(c),
    );
    const b = await runReceiptSerialized(['order:y'], (c) =>
      Promise.resolve(c),
    );
    expect(a).toBe(false);
    expect(b).toBe(false);
  });

  it('different keys do not block each other', async () => {
    const seen: string[] = [];
    await Promise.all([
      runReceiptSerialized(['order:1'], async () => {
        await tick();
        seen.push('a');
      }),
      runReceiptSerialized(['order:2'], (c) => {
        seen.push(c ? 'b-contended' : 'b');
        return Promise.resolve();
      }),
    ]);
    expect(seen).toContain('b');
  });

  it('multi-key (entity + reference) serialises on the shared reference', async () => {
    const flags: boolean[] = [];
    await Promise.all([
      runReceiptSerialized(
        ['order:1', 'receipt-ref:instapay:R1'],
        async (c) => {
          await tick();
          flags.push(c);
        },
      ),
      runReceiptSerialized(['order:2', 'receipt-ref:instapay:R1'], (c) => {
        flags.push(c);
        return Promise.resolve();
      }),
    ]);
    expect(flags.filter((c) => !c)).toHaveLength(1);
    expect(flags.filter((c) => c)).toHaveLength(1);
  });

  it('a throwing winner releases the lock for the next caller', async () => {
    await expect(
      runReceiptSerialized(['order:z'], () =>
        Promise.reject(new Error('boom')),
      ),
    ).rejects.toThrow('boom');
    const after = await runReceiptSerialized(['order:z'], (c) =>
      Promise.resolve(c),
    );
    expect(after).toBe(false);
  });
});
