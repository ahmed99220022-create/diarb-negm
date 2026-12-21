// Reliability8 ctx bodies B (recurring/commerce) — split for VM memory.
import { RecurringService } from './recurring/recurring.service';
import { CommerceService } from './commerce/commerce.module';
import type { FencingContext } from './reliability';
const lostCtx = (): FencingContext => ({
  fencingToken: 1,
  isCurrent: () => false,
  assertCurrent: () => {
    throw new Error('lock test lost');
  },
  verifyCurrent: async () => {
    throw new Error('lock test lost');
  },
  verifyInTransaction: async () => {
    throw new Error('lock test lost');
  },
  signal: new AbortController().signal,
  stop: () => undefined,
});
describe('P1-1 ctx reaches exclusive task bodies (commit points)', () => {
  it('recurring sweep aborts on lost ctx before expiring drafts', async () => {
    const update = jest.fn(async () => ({ affected: 1 }));
    const fake = {
      drafts: {
        find: async () => [
          { id: 'd1', status: 'pending', expiresAt: new Date(0) },
        ],
        update,
      },
      subs: { createQueryBuilder: jest.fn() },
    };
    await expect(
      RecurringService.prototype.sweep.call(
        fake as never,
        new Date(),
        lostCtx(),
      ),
    ).rejects.toThrow(/lost/);
    expect(update).not.toHaveBeenCalled();
  });
  it('stale-order sweep aborts on lost ctx before stamping/notifying', async () => {
    const chain: Record<string, unknown> = {};
    for (const m of ['where', 'andWhere', 'orderBy', 'take'])
      chain[m] = () => chain;
    chain.getMany = async () => [{ id: 'ord1' }];
    const fake = {
      orders: { createQueryBuilder: () => chain },
      staleOrderStaffUserIds: async () => [],
      orderPricedAt: jest.fn(async () => null),
      notify: jest.fn(async () => undefined),
    };
    await expect(
      CommerceService.prototype.sweepStaleOrders.call(
        fake as never,
        new Date(),
        lostCtx(),
      ),
    ).rejects.toThrow(/lost/);
    expect(fake.notify).not.toHaveBeenCalled();
  });
});
