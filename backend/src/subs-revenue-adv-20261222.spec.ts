// Subs/revenue adversarial audit 2026-12-22 (stage7 a35370ee).
// P1: ANY confirmed subscription payment completed the pending
// terms — an arrears payment at the OLD price (owner cash door /
// manual record / already-settled receipt) fabricated the vendor's
// «موافق» AND marked the NEW higher fees paid, so they applied at
// their effective date without the difference ever being paid.
// Completion must be amount-aware: only a payment covering the
// pending monthly amount (exact, or an integer multiple for a
// multi-month prepay) completes the terms.
// P2: parseGlobalCommissionRate turned a corrupt stored value
// ({percent:null} / "" / true) into 0%/1% while the admin headline
// reader falls back to 10% — reports and owed disagreed, and a
// corrupt row silently zeroed commission for non-explicit vendors.
// P2: subscriptionAccrues(invalid model) was false while
// commissionAccrues(invalid) is also false — a corrupt/legacy
// revenueModel made the vendor owe NOTHING on either leg, although
// every other door (scheduler skip, cash-paid gate, `?? 'subscription'`
// defaults) treats non-'commission' as subscription.
// P3: extendedDueOn accepted nonexistent calendar dates
// (2026-02-31) as a commission deadline.
import { PeopleService } from './people/people.module';
import { AuditLog, Notification, Vendor, VendorTeamMember } from './entities';
import {
  commissionAccrues,
  parseGlobalCommissionRate,
  subscriptionAccrues,
} from './commission';
import { extendedDueOn } from './commission-freeze';

const VENDOR_ID = '11111111-2222-4333-8444-555555555555';
const OWNER_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const ADMIN_ID = 'cccccccc-dddd-4eee-8fff-000000000000';

type Pending = {
  kind: string;
  amountMonthly: number;
  commissionPercent: number;
  revenueModel: string;
  effectiveDate: string | null;
  agreedAt: string | null;
  paidConfirmedAt: string | null;
  since?: string | null;
};
type VendorRow = Record<string, unknown> & {
  id: string;
  ownerId: string;
  nameAr: string;
  status: string;
  activationState: string;
  trialEndsAt: string | null;
  termsAgreedAt: Date | null;
  pendingTerms: Pending | null;
};

function makeVendor(pending: Pending, activationState: string): VendorRow {
  return {
    id: VENDOR_ID,
    ownerId: OWNER_ID,
    nameAr: 'نشاط اختبار',
    status: 'approved',
    categoryId: 'cat-1',
    activationState,
    trialEndsAt: null,
    trialDays: null,
    termsAgreedAt: null,
    revenueModel: 'subscription',
    commissionPercent: 0,
    commissionExplicit: false,
    activityFrozen: false,
    createdAt: new Date('2026-11-01T00:00:00Z'),
    pendingTerms: pending,
  };
}

function makeService(vendor: VendorRow) {
  const bells: { type: string }[] = [];
  const audits: { action: string }[] = [];
  const vendorRepo = {
    findOne: () => Promise.resolve(vendor),
    save: (v: VendorRow) => Promise.resolve(v),
    update: (_where: unknown, patch: Record<string, unknown>) => {
      Object.assign(vendor, patch);
      return Promise.resolve({ affected: 1 });
    },
  };
  const repos = new Map<unknown, unknown>([
    [Vendor, vendorRepo],
    [
      VendorTeamMember,
      {
        findOne: () => Promise.resolve(null),
        find: () => Promise.resolve([]),
      },
    ],
    [
      Notification,
      {
        create: (x: { type: string }) => x,
        save: (x: { type: string }) => {
          bells.push(x);
          return Promise.resolve(x);
        },
        find: () => Promise.resolve([]),
      },
    ],
    [
      AuditLog,
      {
        create: (x: { action: string }) => x,
        save: (x: { action: string }) => {
          audits.push(x);
          return Promise.resolve(x);
        },
      },
    ],
  ]);
  const mgr = {
    query: (sql: string) =>
      Promise.resolve(
        sql.includes('pg_try_advisory') ? [{ locked: true }] : [],
      ),
    getRepository: (entity: unknown) => {
      const repo = repos.get(entity);
      if (!repo)
        throw new Error(
          `unexpected repository ${(entity as { name: string }).name}`,
        );
      return repo;
    },
    transaction: <T>(fn: (m: unknown) => Promise<T>) => fn(mgr),
  };
  const svc = Object.create(PeopleService.prototype) as Record<string, unknown>;
  svc.ds = {
    transaction: <T>(fn: (m: unknown) => Promise<T>) => fn(mgr),
    getRepository: (entity: unknown) => repos.get(entity),
  };
  svc.vendors = vendorRepo;
  svc.team = repos.get(VendorTeamMember);
  svc.notifications = repos.get(Notification);
  svc.audit = repos.get(AuditLog);
  svc.push = undefined;
  return { svc: svc as unknown as PeopleService, bells, audits, vendor };
}

const futureFeeChange = (): Pending => ({
  kind: 'fee_change',
  amountMonthly: 500,
  commissionPercent: 0,
  revenueModel: 'subscription',
  effectiveDate: '2999-01-01',
  agreedAt: null,
  paidConfirmedAt: null,
});

describe('P1 pending terms complete only on a covering payment', () => {
  it('arrears payment at the old price does NOT agree/pay the new fees', async () => {
    const { svc, bells, vendor } = makeService(
      makeVendor(futureFeeChange(), 'active'),
    );
    await svc.onSubscriptionPaymentConfirmed(VENDOR_ID, ADMIN_ID, 100);
    expect(vendor.pendingTerms?.agreedAt).toBeNull();
    expect(vendor.pendingTerms?.paidConfirmedAt).toBeNull();
    expect(vendor.termsAgreedAt).toBeNull();
    expect(bells).toHaveLength(0);
  });

  it('a payment covering the pending monthly amount still completes early-pay', async () => {
    const { svc, vendor } = makeService(
      makeVendor(futureFeeChange(), 'active'),
    );
    await svc.onSubscriptionPaymentConfirmed(VENDOR_ID, ADMIN_ID, 500);
    expect(vendor.pendingTerms?.paidConfirmedAt).toBeTruthy();
    expect(vendor.pendingTerms?.agreedAt).toBeTruthy();
  });

  it('multi-month prepay (integer multiple) completes; non-multiple does not', async () => {
    const a = makeService(makeVendor(futureFeeChange(), 'active'));
    await a.svc.onSubscriptionPaymentConfirmed(VENDOR_ID, ADMIN_ID, 1500);
    expect(a.vendor.pendingTerms?.paidConfirmedAt).toBeTruthy();

    const b = makeService(makeVendor(futureFeeChange(), 'active'));
    await b.svc.onSubscriptionPaymentConfirmed(VENDOR_ID, ADMIN_ID, 600);
    expect(b.vendor.pendingTerms?.paidConfirmedAt).toBeNull();
    expect(b.vendor.pendingTerms?.agreedAt).toBeNull();
  });

  it('initial activation: short payment does not activate, full does', async () => {
    const pending: Pending = {
      kind: 'initial',
      amountMonthly: 150,
      commissionPercent: 5,
      revenueModel: 'both',
      effectiveDate: null,
      agreedAt: null,
      paidConfirmedAt: null,
      since: '2026-12-01',
    };
    const short = makeService(makeVendor({ ...pending }, 'pending_agreement'));
    await short.svc.onSubscriptionPaymentConfirmed(VENDOR_ID, ADMIN_ID, 50);
    expect(short.vendor.activationState).toBe('pending_agreement');
    expect(short.vendor.pendingTerms?.agreedAt).toBeNull();
  });
});

describe('P2 corrupt global commission rate falls back like the headline', () => {
  it('null / empty / boolean percent = 10% default, never 0 or 1', () => {
    expect(parseGlobalCommissionRate({ percent: null })).toBe(10);
    expect(parseGlobalCommissionRate({ percent: '' })).toBe(10);
    expect(parseGlobalCommissionRate({ percent: true })).toBe(10);
    expect(parseGlobalCommissionRate({ percent: '5' })).toBe(10);
    expect(parseGlobalCommissionRate(null)).toBe(10);
    expect(parseGlobalCommissionRate({})).toBe(10);
  });
  it('a real stored number still wins, incl. explicit 0', () => {
    expect(parseGlobalCommissionRate({ percent: 0 })).toBe(0);
    expect(parseGlobalCommissionRate({ percent: 7.5 })).toBe(7.5);
    expect(parseGlobalCommissionRate({ percent: 150 })).toBe(100);
  });
});

describe('P2 invalid revenue model still owes the subscription leg', () => {
  it('non-commission garbage behaves as the subscription default', () => {
    expect(subscriptionAccrues('garbage')).toBe(true);
    expect(commissionAccrues('garbage')).toBe(false);
    expect(subscriptionAccrues('commission')).toBe(false);
    expect(subscriptionAccrues('both')).toBe(true);
    expect(subscriptionAccrues(null)).toBe(true);
  });
});

describe('P3 commission deadline extension needs a real date', () => {
  it('2026-02-31 is refused, 2026-03-01 accepted', () => {
    expect(
      extendedDueOn({
        today: '2026-02-01',
        currentDueOn: '2026-02-10',
        until: '2026-02-31',
      }),
    ).toBeNull();
    expect(
      extendedDueOn({
        today: '2026-02-01',
        currentDueOn: '2026-02-10',
        until: '2026-03-01',
      }),
    ).toBe('2026-03-01');
  });
});
