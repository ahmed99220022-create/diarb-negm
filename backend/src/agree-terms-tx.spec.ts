// R4-D440/D410 unit regression — agree-terms must run its whole
// transition on the advisory transaction's manager (ONE pool
// connection per agree; before, the transaction held a connection
// while the work used others, so a burst of ~10+ approvals for
// different activities could self-deadlock into 500s), and a loser
// that waited on ANOTHER process's advisory lock (try-lock failed)
// must get the same Arabic 409 as an in-process loser, while a
// sequential repeat stays idempotent with no second notification.
import { PeopleService } from './people/people.module';
import {
  AppConfig,
  AuditLog,
  Notification,
  User,
  Vendor,
  VendorTeamMember,
} from './entities';
import type { AuthedUser } from './common';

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
  pendingTerms: {
    kind: string;
    amountMonthly: number;
    commissionPercent: number;
    revenueModel: string;
    effectiveDate: null;
    agreedAt: string | null;
    paidConfirmedAt: null;
  };
};
type BellRow = { type: string; [key: string]: unknown };
type MockRepo =
  | {
      findOne: () => Promise<VendorRow>;
      save: (v: VendorRow) => Promise<VendorRow>;
    }
  | { findOne: () => Promise<{ id: string; role: string }> }
  | { findOne: () => Promise<null>; find: () => Promise<never[]> }
  | {
      create: (x: BellRow) => BellRow;
      save: (x: BellRow) => Promise<BellRow>;
      find: () => Promise<never[]>;
    }
  | {
      create: <T>(x: T) => T;
      save: <T>(x: T) => Promise<T>;
    }
  | {
      findOne: () => Promise<{
        value: { instapay: string; wallets: Record<string, never> };
      }>;
    };
type PeopleInternals = {
  ds: {
    transaction: <T>(fn: (m: unknown) => Promise<T>) => Promise<T>;
    getRepository: (entity: { name: string }) => never;
  };
  push: undefined;
  [key: string]: unknown;
};

const VENDOR_ID = '11111111-2222-4333-8444-555555555555';
const OWNER_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

function makeVendor(agreedAt: string | null): VendorRow {
  return {
    id: VENDOR_ID,
    ownerId: OWNER_ID,
    nameAr: 'نشاط اختبار',
    status: 'approved',
    categoryId: 'cat-1',
    activationState: agreedAt ? 'pending_payment' : 'pending_agreement',
    trialEndsAt: null,
    trialDays: null,
    termsAgreedAt: agreedAt ? new Date() : null,
    revenueModel: 'both',
    commissionPercent: 5,
    pendingTerms: {
      kind: 'initial',
      amountMonthly: 150,
      commissionPercent: 5,
      revenueModel: 'both',
      effectiveDate: null,
      agreedAt,
      paidConfirmedAt: null,
    },
  };
}

/** Fake transaction manager: records every repository it hands out.
 *  The service's default repositories are booby-trapped — any work
 *  escaping the transaction manager (a second pool connection)
 *  throws and fails the test. */
function makeService(opts: { tryLocked: boolean; vendor: VendorRow }): {
  svc: PeopleService;
  used: string[];
  bells: BellRow[];
  vendor: VendorRow;
} {
  const svc = Object.create(PeopleService.prototype) as PeopleInternals;
  const used: string[] = [];
  const bells: BellRow[] = [];
  const vendor = opts.vendor;
  const repos = new Map<unknown, MockRepo>([
    [
      Vendor,
      {
        findOne: (): Promise<VendorRow> => Promise.resolve(vendor),
        save: (v: VendorRow): Promise<VendorRow> => Promise.resolve(v),
      },
    ],
    [
      User,
      {
        findOne: (): Promise<{ id: string; role: string }> =>
          Promise.resolve({ id: OWNER_ID, role: 'vendor' }),
      },
    ],
    [
      VendorTeamMember,
      {
        findOne: (): Promise<null> => Promise.resolve(null),
        find: (): Promise<never[]> => Promise.resolve([]),
      },
    ],
    [
      Notification,
      {
        create: (x: BellRow): BellRow => x,
        save: (x: BellRow): Promise<BellRow> => {
          bells.push(x);
          return Promise.resolve(x);
        },
        find: (): Promise<never[]> => Promise.resolve([]),
      },
    ],
    [
      AuditLog,
      {
        create: <T>(x: T): T => x,
        save: <T>(x: T): Promise<T> => Promise.resolve(x),
      },
    ],
    [
      AppConfig,
      {
        findOne: (): Promise<{
          value: { instapay: string; wallets: Record<string, never> };
        }> =>
          Promise.resolve({
            value: { instapay: 'owner@instapay', wallets: {} },
          }),
      },
    ],
  ]);
  type Mgr = {
    query: (sql: string) => Promise<{ locked: boolean }[]>;
    getRepository: (entity: { name: string }) => MockRepo;
    transaction: <T>(fn: (m: Mgr) => Promise<T>) => Promise<T>;
  };
  const mgr: Mgr = {
    query: (sql: string): Promise<{ locked: boolean }[]> => {
      used.push(sql.includes('pg_try_advisory') ? 'try-lock' : 'blocking-lock');
      return Promise.resolve(
        sql.includes('pg_try_advisory') ? [{ locked: opts.tryLocked }] : [],
      );
    },
    getRepository: (entity: { name: string }): MockRepo => {
      used.push(`repo:${entity.name}`);
      const repo = repos.get(entity);
      if (!repo) throw new Error(`unexpected repository ${entity.name}`);
      return repo;
    },
    transaction: <T>(fn: (m: Mgr) => Promise<T>): Promise<T> => fn(mgr),
  };
  // R4-D440 freeze regression: reading through the DataSource (a
  // second pool connection) while the transaction holds its own is
  // exactly what re-broke the 12-burst after commission-late-freeze
  // (the frozen-notification check in notify used this.ds). Record
  // any such escape — the suppression check swallows errors, so a
  // throwing trap alone would pass silently; the winner case asserts
  // no 'ds-repo:' entry was recorded.
  svc.ds = {
    transaction: <T>(fn: (m: unknown) => Promise<T>): Promise<T> => fn(mgr),
    getRepository: (entity: { name: string }): never => {
      used.push(`ds-repo:${entity.name}`);
      throw new Error(
        `DataSource repository ${entity.name} used — second connection`,
      );
    },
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
    'config',
    'appConfig',
    'notifications',
  ])
    svc[name] = trap(name);
  svc.push = undefined;
  return { svc: svc as unknown as PeopleService, used, bells, vendor };
}

const user: AuthedUser = {
  id: OWNER_ID,
  sub: OWNER_ID,
  phone: null,
  role: 'vendor',
};

describe('R4-D440 agree-terms single-connection + cross-process loser', () => {
  it('winner: whole transition on the transaction manager, one bell, payment details returned', async () => {
    const { svc, used, bells, vendor } = makeService({
      tryLocked: true,
      vendor: makeVendor(null),
    });
    const out = await svc.agreeVendorTerms(user, VENDOR_ID);
    expect(out.needsPayment).toBe(true);
    expect(out.ownerPaymentDetails?.instapay).toBe('owner@instapay');
    expect(vendor.activationState).toBe('pending_payment');
    expect(bells).toHaveLength(1);
    expect(bells[0].type).toBe('vendor_terms_agreed');
    // Try-lock succeeded => no blocking wait, and every repository
    // came from mgr (the booby traps above prove no second conn).
    expect(used).toContain('try-lock');
    expect(used).not.toContain('blocking-lock');
    expect(used.some((u) => u.startsWith('repo:'))).toBe(true);
    // Freeze-regression guard: notify's frozen-suppression check
    // (vendor_terms_agreed carries a vendorId and is not a
    // freeze-allowed type, so it really queries) must read through
    // mgr, never the DataSource/pool.
    expect(used.some((u) => u.startsWith('ds-repo:'))).toBe(false);
  });

  it('cross-process loser: try-lock failed, winner already agreed — Arabic 409, no bell', async () => {
    const { svc, used, bells } = makeService({
      tryLocked: false,
      vendor: makeVendor(new Date().toISOString()),
    });
    const err: unknown = await svc.agreeVendorTerms(user, VENDOR_ID).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toMatchObject({ status: 409 });
    expect(err instanceof Error ? err.message : '').toMatch(/[\u0600-\u06FF]/);
    expect(used).toEqual(expect.arrayContaining(['try-lock', 'blocking-lock']));
    expect(bells).toHaveLength(0);
  });

  it('sequential repeat: try-lock succeeds, already agreed — idempotent, no bell', async () => {
    const { svc, bells } = makeService({
      tryLocked: true,
      vendor: makeVendor(new Date().toISOString()),
    });
    const out = await svc.agreeVendorTerms(user, VENDOR_ID);
    expect(out.needsPayment).toBe(true);
    expect(bells).toHaveLength(0);
  });
});
