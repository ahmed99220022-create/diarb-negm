// Reliability8 ctx bodies A (finance/backup/audit) — split for VM memory.
import { FinanceService } from './finance/finance.module';
import { BackupService } from './backup/backup.service';
import { runAuditChainVerification } from './audit-hash-chain';
import type { FencingContext } from './reliability';
const lostCtx = (): FencingContext => ({
  fencingToken: 1,
  isCurrent: () => false,
  assertCurrent: () => {
    throw new Error('lock test lost');
  },
  verifyCurrent: () => Promise.reject(new Error('lock test lost')),
  verifyInTransaction: () => Promise.reject(new Error('lock test lost')),
  signal: new AbortController().signal,
  stop: () => undefined,
});
describe('P1-1 ctx reaches exclusive task bodies (commit points)', () => {
  it('finance checks abort on lost ctx before any check runs', async () => {
    const check = jest.fn(() => Promise.resolve({}));
    const fake = {
      users: {
        find: () => Promise.resolve([{ id: 'o1', email: 'owner@example.com' }]),
      },
      checkReceivables: check,
      checkRecurringReminders: check,
      checkBudgetAlerts: check,
    };
    await expect(
      FinanceService.prototype.runScheduledFinanceChecks.call(
        fake as never,
        lostCtx(),
      ),
    ).rejects.toThrow(/lost/);
    expect(check).not.toHaveBeenCalled();
  });
  it('backup nightly aborts on lost ctx before reaping/creating', async () => {
    const reapStale = jest.fn(() => Promise.resolve(undefined));
    const fake = {
      enabled: () => true,
      ensureSchema: () => Promise.resolve(undefined),
      reapStale,
      dispatchAlert: () => Promise.resolve(undefined),
    };
    delete process.env.PLATFORM_BACKUP_NIGHTLY_DISABLED;
    await expect(
      BackupService.prototype.nightlyTick.call(
        fake as never,
        new Date(),
        lostCtx(),
      ),
    ).rejects.toThrow(/lost/);
    expect(reapStale).not.toHaveBeenCalled();
  });
  it('audit verification aborts on lost ctx before any query', async () => {
    const query = jest.fn(() => Promise.resolve([]));
    await expect(
      runAuditChainVerification({ query } as never, new Date(), {
        ctx: lostCtx(),
      }),
    ).rejects.toThrow(/lost/);
    expect(query).not.toHaveBeenCalled();
  });
});
