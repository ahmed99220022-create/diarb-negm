// Post-wipe (2026-12-12): (1) guest section counts stuck loading after
// factory wipe; (2) merged classifieds activity kept a 100 EGP
// subscription due. Behavioural: vm-extract the catalog loader from
// index.html; fake DataSource for healMergedAdsActivity.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';
jest.mock('./rbac', () => ({ BASE_ROLE_PERMISSIONS: {}, ADMIN_PERMISSIONS: [] }));
jest.mock('./role-permissions', () => ({ STAFF_ROLE_DEFS: [], VENDOR_RECEPTIONIST_PERMISSIONS: [] }));
import { healMergedAdsActivity, MERGED_ADS_ACTIVITY_NAME } from './seed';
import { Category, Vendor, User, Subscription, SubscriptionPayment } from './entities';
import { isUndeliverableEmailDomain } from './email-domain';

const HTML = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'index.html'), 'utf-8');

function catalogSandbox(opts: any) {
  const start = HTML.indexOf('var __dnCatalogPromise');
  const end = HTML.indexOf('function dnEnsureCatalog()', start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const sb: any = {
    console, setTimeout, Promise, Date, Array,
    window: { __dnEntered: true },
    S: { cart: [], newsItems: [] },
    dnPollScreen: () => opts.screen,
    refreshServerVendors: opts.vendors,
    refreshServerProducts: opts.products,
    dnGetDeduped: opts.news || (() => Promise.resolve([])),
    render: () => { sb.__renders = (sb.__renders || 0) + 1; },
  };
  vm.createContext(sb);
  vm.runInContext(HTML.slice(start, end), sb);
  return sb;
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

  it('catalog needed on home regardless of leftover role (owner session -> guest home)', async () => {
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
  });
});

function fakeDs(target: any) {
  const deleted: any[] = [];
  const saved: any[] = [];
  const repos = new Map<any, any>([
    [Category, { findOne: async () => ({ id: 'cat-cls', slug: 'classifieds' }) }],
    [Vendor, {
      find: async (q: any) => (typeof q?.where?.nameAr === 'string' && target ? [target] : []),
      findOne: async () => target,
      create: (x: any) => ({ ...x }),
      save: async (x: any) => { saved.push(x); return { id: 'v-cls', ...x }; },
    }],
    [User, { findOne: async () => ({ id: 'u-owner', role: 'admin' }) }],
    [Subscription, {
      find: async () => [{ id: 'sub-1', vendorId: 'v-cls', paidAt: null }],
      delete: async (w: any) => { deleted.push(['Subscription', w]); },
    }],
    [SubscriptionPayment, { delete: async (w: any) => { deleted.push(['SubscriptionPayment', w]); } }],
  ]);
  return { ds: { getRepository: (e: any) => repos.get(e) } as any, deleted, saved };
}

describe('post-wipe merged classifieds dues', () => {
  it('existing activity: terms zeroed and subscription rows deleted', async () => {
    const target = {
      id: 'v-cls', nameAr: MERGED_ADS_ACTIVITY_NAME, categoryId: 'cat-cls',
      commissionPercent: 0, commissionExplicit: false, revenueModel: 'subscription',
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
      nameAr: MERGED_ADS_ACTIVITY_NAME, commissionPercent: 0,
      commissionExplicit: true, revenueModel: 'commission', pendingTerms: null,
    });
  });
});


describe('post-wipe duplicate merged classifieds activities', () => {
  it('same-name duplicates converge to the earliest row', async () => {
    const keep = { id: 'v-1', nameAr: MERGED_ADS_ACTIVITY_NAME, categoryId: 'cat-cls', commissionPercent: 0, commissionExplicit: true, revenueModel: 'commission', pendingTerms: null };
    const dup = { ...keep, id: 'v-2' };
    const deleted: any[] = [];
    const repos = new Map<any, any>([
      [Category, { findOne: async () => ({ id: 'cat-cls', slug: 'classifieds' }) }],
      [Vendor, {
        find: async (q: any) => (typeof q?.where?.nameAr === 'string' ? [keep, dup] : []),
        findOne: async () => keep,
        create: (x: any) => ({ ...x }),
        save: async (x: any) => x,
      }],
      [User, { findOne: async () => ({ id: 'u-owner', role: 'admin' }) }],
      [Subscription, { find: async () => [], delete: async () => undefined }],
      [SubscriptionPayment, { delete: async () => undefined }],
    ]);
    const ds: any = {
      getRepository: (e: any) => repos.get(e),
      transaction: async (fn: any) => fn({
        update: async () => undefined,
        delete: async (e: any, w: any) => { deleted.push([e?.name, w]); },
        query: async () => undefined,
      }),
    };
    const r: any = await healMergedAdsActivity(ds);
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
    expect(isUndeliverableEmailDomain('ahmed99220022+r6@gmail.com')).toBe(false);
  });
});
