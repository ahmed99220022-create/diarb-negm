// Post-wipe (2026-12-12): (1) guest section counts stuck loading after
// factory wipe; (2) merged classifieds activity kept a 100 EGP
// subscription due. Behavioural: vm-extract the catalog loader from
// index.html; fake DataSource for healMergedAdsActivity.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';
jest.mock('./rbac', () => ({
  BASE_ROLE_PERMISSIONS: {},
  ADMIN_PERMISSIONS: [],
}));
jest.mock('./role-permissions', () => ({
  STAFF_ROLE_DEFS: [],
  VENDOR_RECEPTIONIST_PERMISSIONS: [],
}));
import { healMergedAdsActivity, MERGED_ADS_ACTIVITY_NAME } from './seed';
import {
  Category,
  Vendor,
  User,
  Subscription,
  SubscriptionPayment,
} from './entities';
import { isUndeliverableEmailDomain } from './email-domain';
import type { DataSource, EntityManager } from 'typeorm';

type VendorRow = {
  id: string;
  nameAr: string;
  categoryId: string;
  commissionPercent: number;
  commissionExplicit: boolean;
  revenueModel: string;
  pendingTerms: { amountMonthly: number } | null;
};
type WhereQuery = { where?: { nameAr?: unknown } };
type MockRepo =
  | { findOne: () => Promise<{ id: string; slug: string }> }
  | {
      find: (q: WhereQuery) => Promise<VendorRow[]>;
      findOne: () => Promise<VendorRow | null>;
      create: (x: VendorRow) => VendorRow;
      save: (x: VendorRow) => Promise<VendorRow>;
    }
  | { findOne: () => Promise<{ id: string; role: string }> }
  | {
      find: () => Promise<{ id: string; vendorId: string; paidAt: null }[]>;
      delete: (w: { id: string }) => Promise<undefined>;
    }
  | { delete: (w: { id: string }) => Promise<undefined> }
  | {
      find: () => Promise<never[]>;
      delete: () => Promise<undefined>;
    };

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

type CatalogOpts = {
  screen: { role: string; page: string; adminTab?: string };
  vendors: () => Promise<unknown>;
  products: () => Promise<unknown>;
  news?: () => Promise<unknown>;
};
type CatalogSandbox = {
  console: Console;
  setTimeout: (fn: () => void, ms?: number) => number;
  __timers: Array<{ fn: () => void; ms: number }>;
  Promise: PromiseConstructor;
  Date: DateConstructor;
  Array: ArrayConstructor;
  window: { __dnEntered: boolean };
  S: { cart: never[]; newsItems: never[] };
  dnPollScreen: () => CatalogOpts['screen'];
  refreshServerVendors: () => Promise<unknown>;
  refreshServerProducts: () => Promise<unknown>;
  dnGetDeduped: () => Promise<unknown>;
  render: () => void;
  __renders?: number;
  __dnCatalogLoaded?: boolean;
  dnLoadCatalog?: () => Promise<boolean>;
  dnCatalogNeeded?: () => boolean;
};

function catalogSandbox(opts: CatalogOpts): CatalogSandbox & {
  dnLoadCatalog: () => Promise<boolean>;
  dnCatalogNeeded: () => boolean;
} {
  const start = HTML.indexOf('var __dnCatalogPromise');
  const end = HTML.indexOf('function dnEnsureCatalog()', start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const sb: CatalogSandbox = {
    console,
    // Capture retry timers instead of scheduling real ones: the
    // catalog loader reschedules a 30.5s retry on failure, and a
    // real timer kept Jest alive forever (open-handle blocker).
    __timers: [],
    setTimeout: (fn: () => void, ms?: number) => {
      sb.__timers.push({ fn, ms: ms ?? 0 });
      return sb.__timers.length;
    },
    Promise,
    Date,
    Array,
    window: { __dnEntered: true },
    S: { cart: [], newsItems: [] },
    dnPollScreen: () => opts.screen,
    refreshServerVendors: opts.vendors,
    refreshServerProducts: opts.products,
    dnGetDeduped: opts.news || (() => Promise.resolve([])),
    render: () => {
      sb.__renders = (sb.__renders || 0) + 1;
    },
  };
  vm.createContext(sb);
  vm.runInContext(HTML.slice(start, end), sb);
  if (!sb.dnLoadCatalog || !sb.dnCatalogNeeded) {
    throw new Error('catalog loader was not defined');
  }
  return sb as CatalogSandbox & {
    dnLoadCatalog: () => Promise<boolean>;
    dnCatalogNeeded: () => boolean;
  };
}
const tick = () => new Promise((r) => setImmediate(r));

describe('post-wipe catalog counts', () => {
  it('empty vendors resolves loaded even if products/news never settle', async () => {
    const sb = catalogSandbox({
      screen: { role: 'customer', page: 'home' },
      vendors: () => Promise.resolve([]),
      products: () => new Promise(() => undefined),
      news: () => new Promise(() => undefined),
    });
    await expect(sb.dnLoadCatalog()).resolves.toBe(true);
    expect(sb.__dnCatalogLoaded).toBe(true);
    expect(sb.__renders).toBeGreaterThan(0);
  });

  it('catalog needed on home regardless of leftover role (owner session -> guest home)', () => {
    const sb = catalogSandbox({
      screen: { role: 'admin', page: 'home', adminTab: 'dash' },
      vendors: () => Promise.resolve([]),
      products: () => Promise.resolve([]),
    });
    expect(sb.dnCatalogNeeded()).toBe(true);
  });

  it('vendors failure does not mark loaded from empty products alone', async () => {
    const sb = catalogSandbox({
      screen: { role: 'customer', page: 'home' },
      vendors: () => Promise.reject(new Error('down')),
      products: () => Promise.resolve([]),
    });
    await expect(sb.dnLoadCatalog()).resolves.toBe(false);
    await tick();
    expect(sb.__dnCatalogLoaded).toBe(false);
    // Retry is scheduled (captured, not a real open handle).
    expect(sb.__timers.map((t) => t.ms)).toContain(30500);
  });
});

function fakeDs(target: VendorRow | null): {
  ds: DataSource;
  deleted: [string, { id: string }][];
  saved: VendorRow[];
} {
  const deleted: [string, { id: string }][] = [];
  const saved: VendorRow[] = [];
  const repos = new Map<unknown, MockRepo>([
    [
      Category,
      {
        findOne: (): Promise<{ id: string; slug: string }> =>
          Promise.resolve({ id: 'cat-cls', slug: 'classifieds' }),
      },
    ],
    [
      Vendor,
      {
        find: (q: WhereQuery): Promise<VendorRow[]> =>
          Promise.resolve(
            typeof q.where?.nameAr === 'string' && target ? [target] : [],
          ),
        findOne: (): Promise<VendorRow | null> => Promise.resolve(target),
        create: (x: VendorRow): VendorRow => ({ ...x }),
        save: (x: VendorRow): Promise<VendorRow> => {
          saved.push(x);
          return Promise.resolve({ ...x, id: 'v-cls' });
        },
      },
    ],
    [
      User,
      {
        findOne: (): Promise<{ id: string; role: string }> =>
          Promise.resolve({ id: 'u-owner', role: 'admin' }),
      },
    ],
    [
      Subscription,
      {
        find: (): Promise<{ id: string; vendorId: string; paidAt: null }[]> =>
          Promise.resolve([{ id: 'sub-1', vendorId: 'v-cls', paidAt: null }]),
        delete: (w: { id: string }): Promise<undefined> => {
          deleted.push(['Subscription', w]);
          return Promise.resolve(undefined);
        },
      },
    ],
    [
      SubscriptionPayment,
      {
        delete: (w: { id: string }): Promise<undefined> => {
          deleted.push(['SubscriptionPayment', w]);
          return Promise.resolve(undefined);
        },
      },
    ],
  ]);
  return {
    ds: {
      getRepository: (e: unknown): MockRepo | undefined => repos.get(e),
    } as unknown as DataSource,
    deleted,
    saved,
  };
}

describe('post-wipe merged classifieds dues', () => {
  it('existing activity: terms zeroed and subscription rows deleted', async () => {
    const target = {
      id: 'v-cls',
      nameAr: MERGED_ADS_ACTIVITY_NAME,
      categoryId: 'cat-cls',
      commissionPercent: 0,
      commissionExplicit: false,
      revenueModel: 'subscription',
      pendingTerms: { amountMonthly: 100 },
    };
    const { ds, deleted, saved } = fakeDs(target);
    await healMergedAdsActivity(ds);
    expect(target.commissionPercent).toBe(0);
    expect(target.commissionExplicit).toBe(true);
    expect(target.revenueModel).toBe('commission');
    expect(target.pendingTerms).toBeNull();
    expect(saved.length).toBeGreaterThan(0);
    expect(deleted).toEqual([['Subscription', { id: 'sub-1' }]]);
  });

  it('recreated after factory wipe: created with zero terms', async () => {
    const { ds, saved } = fakeDs(null);
    await healMergedAdsActivity(ds);
    expect(saved[0]).toMatchObject({
      nameAr: MERGED_ADS_ACTIVITY_NAME,
      commissionPercent: 0,
      commissionExplicit: true,
      revenueModel: 'commission',
      pendingTerms: null,
    });
  });
});

describe('post-wipe duplicate merged classifieds activities', () => {
  it('same-name duplicates converge to the earliest row', async () => {
    const keep = {
      id: 'v-1',
      nameAr: MERGED_ADS_ACTIVITY_NAME,
      categoryId: 'cat-cls',
      commissionPercent: 0,
      commissionExplicit: true,
      revenueModel: 'commission',
      pendingTerms: null,
    };
    const dup = { ...keep, id: 'v-2' };
    const deleted: [string | undefined, { id: string }][] = [];
    const repos = new Map<unknown, MockRepo>([
      [
        Category,
        {
          findOne: (): Promise<{ id: string; slug: string }> =>
            Promise.resolve({ id: 'cat-cls', slug: 'classifieds' }),
        },
      ],
      [
        Vendor,
        {
          find: (q: WhereQuery): Promise<VendorRow[]> =>
            Promise.resolve(
              typeof q.where?.nameAr === 'string' ? [keep, dup] : [],
            ),
          findOne: (): Promise<VendorRow> => Promise.resolve(keep),
          create: (x: VendorRow): VendorRow => ({ ...x }),
          save: (x: VendorRow): Promise<VendorRow> => Promise.resolve(x),
        },
      ],
      [
        User,
        {
          findOne: (): Promise<{ id: string; role: string }> =>
            Promise.resolve({ id: 'u-owner', role: 'admin' }),
        },
      ],
      [
        Subscription,
        {
          find: (): Promise<never[]> => Promise.resolve([]),
          delete: (): Promise<undefined> => Promise.resolve(undefined),
        },
      ],
      [
        SubscriptionPayment,
        { delete: (): Promise<undefined> => Promise.resolve(undefined) },
      ],
    ]);
    const ds = {
      getRepository: (e: unknown): MockRepo | undefined => repos.get(e),
      transaction: <T>(fn: (m: EntityManager) => Promise<T>): Promise<T> =>
        fn({
          update: (): Promise<undefined> => Promise.resolve(undefined),
          delete: (
            e: { name?: string },
            w: { id: string },
          ): Promise<undefined> => {
            deleted.push([e.name, w]);
            return Promise.resolve(undefined);
          },
          query: (): Promise<undefined> => Promise.resolve(undefined),
        } as unknown as EntityManager),
    } as unknown as DataSource;
    const r = (await healMergedAdsActivity(ds)) as {
      keptId: string;
      removed: number;
    };
    expect(r.keptId).toBe('v-1');
    expect(r.removed).toBe(1);
    expect(deleted).toContainEqual(['Vendor', { id: 'v-2' }]);
  });
});

describe('undeliverable email domains', () => {
  it('suppresses example/test domains, allows real mail', () => {
    expect(isUndeliverableEmailDomain('r6live@example.com')).toBe(true);
    expect(isUndeliverableEmailDomain('a@x.test')).toBe(true);
    expect(isUndeliverableEmailDomain('a@localhost')).toBe(true);
    expect(isUndeliverableEmailDomain('ahmed99220022+r6@gmail.com')).toBe(
      false,
    );
  });
});
