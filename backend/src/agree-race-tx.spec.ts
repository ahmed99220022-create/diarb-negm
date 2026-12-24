// R4-D452 unit regression — agree / grant-trial / change-fees for
// the SAME vendor must serialise CROSS-PROCESS on the same advisory
// key `vendor-terms:<vendorId>`, with every query on the transaction
// manager (one pool connection — the D440 lesson). Before, only
// agree took the advisory lock; grant/change were in-process only,
// so in a second process one could overwrite the other's committed
// pendingTerms (last writer wins on the vendor row). A grant/change
// that waited on another process's lock applies sequentially on the
// committed state (agreedAt preserved / new terms supersede), and
// the D501 noop/null fee-change rejection stays effect-free.
import { PeopleService } from './people/people.module';
import {
  AppConfig,
  AuditLog,
  Booking,
  Category,
  Notification,
  OptionToggle,
  Order,
  PlanPriceHistory,
  RefundRequest,
  Subscription,
  SubscriptionPayment,
  SubscriptionPlan,
  User,
  Vendor,
  VendorTeamMember,
  VendorTermsHistory,
  WalletLedgerEntry,
} from './entities';
import type { AuthedUser } from './common';

const VENDOR_ID = '11111111-2222-4333-8444-555555555555';
const OWNER_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const ADMIN_ID = '99999999-8888-4777-a666-555555555555';
const AGREED_AT = '2026-12-10T10:00:00.000Z';

type PendingTerms = {
  kind: string;
  amountMonthly: number;
  commissionPercent: number;
  revenueModel: string;
  effectiveDate: string | null;
  agreedAt: string | null;
  paidConfirmedAt: string | null;
};
type VendorRow = {
  id: string;
  ownerId: string;
  nameAr: string;
  status: string;
  categoryId: string;
  activationState: string;
  trialEndsAt: null;
  trialDays: null;
  termsAgreedAt: Date | null;
  revenueModel: string;
  commissionPercent: number;
  commissionExplicit: boolean;
  pendingTerms: PendingTerms;
};
function makeVendor(
  over: Partial<Omit<VendorRow, 'pendingTerms'>> & {
    pendingTerms?: PendingTerms | null;
  } = {},
): VendorRow {
  return {
    id: VENDOR_ID,
    ownerId: OWNER_ID,
    nameAr: 'نشاط اختبار',
    status: 'approved',
    categoryId: 'cat-1',
    activationState: 'pending_payment',
    trialEndsAt: null,
    trialDays: null,
    termsAgreedAt: new Date(AGREED_AT),
    revenueModel: 'both',
    commissionPercent: 5,
    commissionExplicit: true,
    pendingTerms: {
      kind: 'initial',
      amountMonthly: 150,
      commissionPercent: 5,
      revenueModel: 'both',
      effectiveDate: null,
      agreedAt: AGREED_AT,
      paidConfirmedAt: null,
    },
    ...over,
  } as VendorRow;
}

/** Fake transaction manager; default repositories are booby-trapped
 *  so any work escaping mgr (a second pool connection) fails. */
type Row = Record<string, unknown>;
function makeService(opts: { tryLocked: boolean; vendor: VendorRow }) {
  type PeopleInternals = Record<string, unknown> & {
    grantVendorTrial: PeopleService['grantVendorTrial'];
    changeVendorFees: PeopleService['changeVendorFees'];
    agreeVendorTerms: PeopleService['agreeVendorTerms'];
  };
  const svc = Object.create(PeopleService.prototype) as PeopleInternals;
  const used: string[] = [];
  const bells: Array<Row & { type: string }> = [];
  const vendor = opts.vendor;
  const empty = {
    find: () => Promise.resolve([]),
    findOne: () => Promise.resolve(null),
  };
  const repos = new Map<unknown, unknown>([
    [
      Vendor,
      {
        findOne: () => Promise.resolve(vendor),
        save: (v: VendorRow) => Promise.resolve(v),
      },
    ],
    [
      User,
      {
        findOne: ({ where }: { where: { id: string } }) =>
          Promise.resolve(
            where.id === ADMIN_ID
              ? { id: ADMIN_ID, role: 'admin', status: 'active' }
              : { id: OWNER_ID, role: 'vendor', status: 'active' },
          ),
        find: () =>
          Promise.resolve([{ id: OWNER_ID, role: 'vendor', status: 'active' }]),
      },
    ],
    [
      VendorTeamMember,
      { findOne: () => Promise.resolve(null), find: () => Promise.resolve([]) },
    ],
    [
      Notification,
      {
        create: (x: Row & { type: string }) => x,
        save: (x: Row & { type: string }) => {
          bells.push(x);
          return Promise.resolve(x);
        },
        find: () => Promise.resolve([]),
      },
    ],
    [
      AuditLog,
      {
        create: (x: Row & { type: string }) => x,
        save: (x: Row) => Promise.resolve(x),
      },
    ],
    [
      AppConfig,
      {
        findOne: () =>
          Promise.resolve({
            value: { instapay: 'owner@instapay', wallets: {} },
          }),
      },
    ],
    // subscriptionSummary context (grant/change with no pending base)
    [
      Category,
      {
        find: () =>
          Promise.resolve([
            { id: 'cat-1', nameAr: 'سوبر ماركت', slug: 'supermarkets' },
          ]),
      },
    ],
    // Platform-veto check (assertOwnerOrGranted) reads toggles on mgr;
    // no toggles = no veto.
    [OptionToggle, { find: () => Promise.resolve([]) }],
    [Subscription, empty],
    [SubscriptionPlan, empty],
    [SubscriptionPayment, empty],
    [RefundRequest, empty],
    [WalletLedgerEntry, empty],
    [PlanPriceHistory, empty],
    [Order, empty],
    [Booking, empty],
    // سجل شروط التاجر (إصلاح فلوس 2026-12-11): منح التجربة/
    // تطبيق الشروط بيكتب صفوفه على mgr نفسه.
    [
      VendorTermsHistory,
      {
        find: () => Promise.resolve([]),
        create: (x: Row & { type: string }) => x,
        save: (x: Row) => Promise.resolve(x),
        update: () => Promise.resolve({}),
      },
    ],
  ]);
  type Mgr = {
    query: (sql: string, params: unknown[]) => Promise<unknown[]>;
    getRepository: (entity: { name: string }) => unknown;
    transaction: (fn: (mgr: Mgr) => Promise<unknown>) => Promise<unknown>;
  };
  const mgr: Mgr = {
    query: (sql: string, params: unknown[]) => {
      used.push(
        `${sql.includes('pg_try_advisory') ? 'try-lock' : 'blocking-lock'}:${String(params[0])}`,
      );
      return Promise.resolve(
        sql.includes('pg_try_advisory') ? [{ locked: opts.tryLocked }] : [],
      );
    },
    getRepository: (entity: { name: string }) => {
      used.push(`repo:${entity.name}`);
      const repo = repos.get(entity);
      if (!repo) throw new Error(`unexpected repository ${entity.name}`);
      return repo;
    },
    transaction: (fn: (mgr: Mgr) => Promise<unknown>) =>
      Promise.resolve(fn(mgr)),
  };
  svc.ds = {
    transaction: (fn: (mgr: Mgr) => Promise<unknown>) =>
      Promise.resolve(fn(mgr)),
    // Tier-1 step-up (auth/stepup-coverage): grant/change-fees now
    // require a fresh password proof — the harness admin is stepped up.
    query: (sql: string) =>
      Promise.resolve(
        sql.includes('FROM auth_sessions')
          ? [
              {
                authTimeAt: new Date(),
                stepUpRequired: false,
                revokedAt: null,
                expiresAt: new Date(Date.now() + 3600_000),
              },
            ]
          : [],
      ),
  };
  const trap = (name: string) =>
    new Proxy(
      {},
      {
        get: () => {
          throw new Error(
            `default repository ${name} used — second connection`,
          );
        },
      },
    );
  for (const name of [
    'vendors',
    'users',
    'team',
    'audit',
    'subs',
    'plans',
    'payments',
    'refunds',
    'walletLedger',
    'priceHistory',
    'config',
    'appConfig',
    'notifications',
    'vendorTermsHistory',
  ])
    svc[name] = trap(name);
  svc.push = undefined;
  return { svc, used, bells, vendor };
}

const admin = {
  id: ADMIN_ID,
  role: 'admin',
  sid: '55555555-6666-4777-8888-999999999999',
} as unknown as AuthedUser;
const owner = { id: OWNER_ID, role: 'vendor' } as unknown as AuthedUser;
const future = () =>
  new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);

describe('R4-D452 agree x grant/change cross-process serialisation', () => {
  it('grant-trial queued behind another process agree — waits on same key, trial applies on agreed terms (agreedAt preserved), one bell, mgr only', async () => {
    const { svc, used, bells, vendor } = makeService({
      tryLocked: false,
      vendor: makeVendor(),
    });
    const out = await svc.grantVendorTrial(admin, VENDOR_ID, { days: 7 });
    expect(used).toContain(`try-lock:vendor-terms:${VENDOR_ID}`);
    expect(used).toContain(`blocking-lock:vendor-terms:${VENDOR_ID}`);
    expect(out.activationState).toBe('trial');
    expect(vendor.pendingTerms.kind).toBe('trial');
    expect(vendor.pendingTerms.agreedAt).toBe(AGREED_AT);
    expect(bells.map((b) => b.type)).toEqual(['vendor_trial_started']);
  });

  it('grant-trial with no pending terms — subscriptionSummary reads on mgr only', async () => {
    const vendor = makeVendor({
      activationState: 'active',
      pendingTerms: null,
      termsAgreedAt: null,
    });
    const { svc, used, bells } = makeService({ tryLocked: true, vendor });
    const out = await svc.grantVendorTrial(admin, VENDOR_ID, { days: 3 });
    expect(out.activationState).toBe('trial');
    expect(vendor.pendingTerms.kind).toBe('trial');
    // The summary context really loaded through the tx manager.
    // SubscriptionPlan is absent on purpose (global-scale scoped
    // load): this vendor has no subscriptions, so no planId is
    // referenced and the plan/price-history loads are skipped
    // entirely instead of scanning whole tables. When subs do
    // reference a plan, the scoped load still rides mgr (repo()
    // helper) — covered in final-gate-perf.spec.
    for (const e of ['Subscription', 'Order', 'Booking', 'AppConfig']) {
      expect(used).toContain(`repo:${e}`);
    }
    expect(bells.map((b) => b.type)).toEqual(['vendor_trial_started']);
  });

  it('change-fees queued behind another process agree — waits on same key, new terms supersede sequentially, one fee-change bell, mgr only', async () => {
    const { svc, used, bells, vendor } = makeService({
      tryLocked: false,
      vendor: makeVendor(),
    });
    const out = await svc.changeVendorFees(admin, VENDOR_ID, {
      amountMonthly: 200,
      effectiveDate: future(),
    });
    expect(used).toContain(`try-lock:vendor-terms:${VENDOR_ID}`);
    expect(used).toContain(`blocking-lock:vendor-terms:${VENDOR_ID}`);
    expect(vendor.pendingTerms).toMatchObject({
      kind: 'fee_change',
      amountMonthly: 200,
      commissionPercent: 5,
      agreedAt: null,
    });
    expect(out.pendingTerms?.amountMonthly).toBe(200);
    expect(bells.map((b) => b.type)).toEqual(['vendor_fee_change']);
  });

  it('change-fees with no pending base — subscriptionSummary base on mgr, explicit change applies', async () => {
    const vendor = makeVendor({
      activationState: 'active',
      pendingTerms: null,
      termsAgreedAt: null,
      revenueModel: 'commission',
      commissionPercent: 5,
    });
    const { svc, used, vendor: v } = makeService({ tryLocked: true, vendor });
    await svc.changeVendorFees(admin, VENDOR_ID, {
      commissionPercent: 8,
      revenueModel: 'commission',
      effectiveDate: future(),
    });
    expect(used).toContain('repo:Subscription');
    expect(v.pendingTerms).toMatchObject({
      kind: 'fee_change',
      commissionPercent: 8,
      agreedAt: null,
    });
  });

  it('D501: change-fees noop (same values) — Arabic rejection, agreed pending untouched, no bell', async () => {
    const { svc, bells, vendor } = makeService({
      tryLocked: true,
      vendor: makeVendor(),
    });
    await expect(
      svc.changeVendorFees(admin, VENDOR_ID, {
        amountMonthly: 150,
        commissionPercent: 5,
        effectiveDate: future(),
      }),
    ).rejects.toMatchObject({
      status: 400,
      message: expect.stringMatching(/[\u0600-\u06FF]/) as string,
    });
    expect(vendor.pendingTerms).toMatchObject({
      kind: 'initial',
      agreedAt: AGREED_AT,
    });
    expect(bells).toHaveLength(0);
  });

  it('D501: change-fees with nothing sent (null components) — Arabic rejection, no bell', async () => {
    const { svc, bells, vendor } = makeService({
      tryLocked: true,
      vendor: makeVendor(),
    });
    await expect(
      svc.changeVendorFees(admin, VENDOR_ID, {
        effectiveDate: future(),
      }),
    ).rejects.toMatchObject({
      status: 400,
      message: expect.stringMatching(/[\u0600-\u06FF]/) as string,
    });
    expect(vendor.pendingTerms).toMatchObject({
      kind: 'initial',
      agreedAt: AGREED_AT,
    });
    expect(bells).toHaveLength(0);
  });

  it('agree after a committed fee-change — agrees to the NEW terms, does not overwrite them', async () => {
    const vendor = makeVendor({
      activationState: 'active',
      termsAgreedAt: null,
      pendingTerms: {
        kind: 'fee_change',
        amountMonthly: 200,
        commissionPercent: 5,
        revenueModel: 'both',
        effectiveDate: future(),
        agreedAt: null,
        paidConfirmedAt: null,
      },
    });
    const { svc, bells } = makeService({ tryLocked: false, vendor });
    const out = await svc.agreeVendorTerms(owner, VENDOR_ID);
    expect(out.needsPayment).toBe(true);
    expect(vendor.pendingTerms.kind).toBe('fee_change');
    expect(vendor.pendingTerms.amountMonthly).toBe(200);
    expect(vendor.pendingTerms.agreedAt).toBeTruthy();
    expect(bells.map((b) => b.type)).toEqual(['vendor_terms_agreed']);
  });
});
