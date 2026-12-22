/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return -- synthetic PG proof harness; embedded-postgres is installed only in the disposable Actions run */
// Visibility-gate PG proof (2026-12-22): closes the NOT RUN from
// diarb-negm-search-favorites-banners-p1-fix-2026-12-22.md — the
// public-product-visibility SQL gate executed on a real (embedded,
// synthetic-only) Postgres, row-by-row against the JS gate, through
// comparePrices / searchDrugs / favorites pin+listMine /
// listProducts / getProduct / listVendorProducts, for guest /
// customer / other-vendor / owner / admin callers.
// Env-gated: without VGATE_PG_PROOF=1 (and embedded-postgres
// installed --no-save by the disposable workflow) it skips, so the
// normal unit gate never depends on a PG binary download.
import { randomUUID } from 'crypto';
import { DataSource } from 'typeorm';
import { Client } from 'pg';
import {
  ALL_ENTITIES,
  AuditLog,
  BookableResource,
  Category,
  Favorite,
  Notification,
  Product,
  Subscription,
  SubscriptionPlan,
  User,
  Vendor,
} from './entities';
import { CatalogService } from './catalog/catalog.module';
import { FavoritesService } from './favorites/favorites.module';
import {
  publicProductVisible,
  publicProductVisibilitySql,
  publicVendorVisible,
} from './public-product-visibility';
import { cairoDayStr } from './common';
import type { AuthedUser } from './common';

const RUN = process.env.VGATE_PG_PROOF === '1';
const describePg = RUN ? describe : describe.skip;

const TODAY = cairoDayStr(new Date())!;
const dayOffset = (n: number): string => {
  const d = new Date(`${TODAY}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

type CatKey =
  | 'rest'
  | 'rest2'
  | 'pharm'
  | 'gov'
  | 'news'
  | 'disabled'
  | 'missing'
  | 'garbage'
  | '';

interface Case {
  label: string;
  vCat: CatKey;
  pCat: CatKey;
  status: string;
  frozen: boolean;
  activation: string;
  trialEndsAt: string | null;
  pendingTerms: Record<string, unknown> | null;
}

const base = (label: string, over: Partial<Case> = {}): Case => ({
  label,
  vCat: 'rest',
  pCat: 'rest',
  status: 'approved',
  frozen: false,
  activation: 'active',
  trialEndsAt: null,
  pendingTerms: null,
  ...over,
});

const fee = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  kind: 'fee_change',
  amountMonthly: 100,
  commissionPercent: 0,
  effectiveDate: dayOffset(-2),
  agreedAt: null,
  paidConfirmedAt: null,
  ...over,
});

const CASES: Case[] = [
  base('base-visible'),
  // approval status
  base('status-pending', { status: 'pending' }),
  base('status-rejected', { status: 'rejected' }),
  base('status-suspended', { status: 'suspended' }),
  base('status-empty', { status: '' }),
  // freeze
  base('frozen', { frozen: true }),
  base('frozen-pending', { frozen: true, status: 'pending' }),
  // activationPowersOn states
  base('trial-running', { activation: 'trial', trialEndsAt: dayOffset(7) }),
  base('trial-ends-today', { activation: 'trial', trialEndsAt: TODAY }),
  base('trial-expired-yesterday', {
    activation: 'trial',
    trialEndsAt: dayOffset(-1),
  }),
  base('trial-no-end-date', { activation: 'trial', trialEndsAt: null }),
  base('pending-agreement', { activation: 'pending_agreement' }),
  base('pending-payment', { activation: 'pending_payment' }),
  base('paused-terms', { activation: 'paused_terms' }),
  base('activation-unknown', { activation: 'weird' }),
  base('activation-empty', { activation: '' }),
  // vendor section
  base('vcat-government', { vCat: 'gov', pCat: 'gov' }),
  base('vcat-news', { vCat: 'news', pCat: 'news' }),
  base('vcat-disabled', { vCat: 'disabled', pCat: 'disabled' }),
  base('vcat-missing', { vCat: 'missing', pCat: 'rest' }),
  base('vcat-garbage', { vCat: 'garbage', pCat: 'rest' }),
  base('vcat-empty', { vCat: '', pCat: 'rest' }),
  // product section (vendor section healthy)
  base('pcat-other-active', { pCat: 'rest2' }),
  base('pcat-government', { pCat: 'gov' }),
  base('pcat-news', { pCat: 'news' }),
  base('pcat-disabled', { pCat: 'disabled' }),
  base('pcat-missing', { pCat: 'missing' }),
  base('pcat-garbage', { pCat: 'garbage' }),
  base('pcat-empty-legacy', { pCat: '' }),
  // fee_change pause (activationPowersOn leg)
  base('fee-due-unpaid', { pendingTerms: fee() }),
  base('fee-due-today-unpaid', {
    pendingTerms: fee({ effectiveDate: TODAY }),
  }),
  base('fee-future-unpaid', {
    pendingTerms: fee({ effectiveDate: dayOffset(3) }),
  }),
  base('fee-due-agreed-paid', {
    pendingTerms: fee({
      agreedAt: dayOffset(-3),
      paidConfirmedAt: dayOffset(-3),
    }),
  }),
  base('fee-due-agreed-unpaid', {
    pendingTerms: fee({ agreedAt: dayOffset(-3) }),
  }),
  base('fee-due-commission-only-agreed', {
    pendingTerms: fee({
      amountMonthly: 0,
      commissionPercent: 5,
      agreedAt: dayOffset(-3),
    }),
  }),
  base('fee-due-commission-only-unagreed', {
    pendingTerms: fee({ amountMonthly: 0, commissionPercent: 5 }),
  }),
  base('fee-due-zero-zero', {
    pendingTerms: fee({ amountMonthly: 0, commissionPercent: 0 }),
  }),
  base('fee-kind-initial-due', {
    pendingTerms: fee({ kind: 'initial' }),
  }),
  base('fee-trial-running-due-unpaid', {
    activation: 'trial',
    trialEndsAt: dayOffset(7),
    pendingTerms: fee(),
  }),
  base('fee-trial-expired-due-unpaid', {
    activation: 'trial',
    trialEndsAt: dayOffset(-1),
    pendingTerms: fee(),
  }),
  // corrupt pendingTerms shapes (jsonb is free-form; JS normalize is
  // the canonical semantics the SQL mirror must match, never 500)
  base('fee-amount-string', { pendingTerms: fee({ amountMonthly: '100' }) }),
  base('fee-amount-exponent-string', {
    pendingTerms: fee({ amountMonthly: '1e2' }),
  }),
  base('fee-amount-spaced-string', {
    pendingTerms: fee({ amountMonthly: ' 100 ' }),
  }),
  base('fee-amount-plus-string', {
    pendingTerms: fee({ amountMonthly: '+100' }),
  }),
  base('fee-amount-dot-five-string', {
    pendingTerms: fee({ amountMonthly: '.5' }),
  }),
  base('fee-amount-boolean-true', {
    pendingTerms: fee({ amountMonthly: true }),
  }),
  base('fee-amount-array', { pendingTerms: fee({ amountMonthly: [100] }) }),
  base('fee-amount-object', { pendingTerms: fee({ amountMonthly: {} }) }),
  base('fee-amount-garbage-string', {
    pendingTerms: fee({ amountMonthly: 'abc' }),
  }),
  base('fee-agreed-empty-strings', {
    pendingTerms: fee({ agreedAt: '', paidConfirmedAt: '' }),
  }),
  base('fee-agreed-objects', {
    pendingTerms: fee({ agreedAt: {}, paidConfirmedAt: {} }),
  }),
  base('fee-effective-leading-space', {
    pendingTerms: fee({ effectiveDate: ` ${dayOffset(-2)}` }),
  }),
  base('fee-effective-garbage', {
    pendingTerms: fee({ effectiveDate: 'garbage' }),
  }),
  // pharmacy subset for searchDrugs (vendor section = pharmacies)
  base('pharm-visible', { vCat: 'pharm', pCat: 'pharm' }),
  base('pharm-frozen', { vCat: 'pharm', pCat: 'pharm', frozen: true }),
  base('pharm-fee-due', { vCat: 'pharm', pCat: 'pharm', pendingTerms: fee() }),
  base('pharm-trial-expired', {
    vCat: 'pharm',
    pCat: 'pharm',
    activation: 'trial',
    trialEndsAt: dayOffset(-1),
  }),
  base('pharm-pcat-government', { vCat: 'pharm', pCat: 'gov' }),
  base('pharm-pcat-disabled', { vCat: 'pharm', pCat: 'disabled' }),
  base('pharm-pending', { vCat: 'pharm', pCat: 'pharm', status: 'pending' }),
];

interface Seeded {
  c: Case;
  vendorId: string;
  productId: string;
  jsProduct: boolean;
  jsVendorPin: boolean;
  jsVendorList: boolean;
}

describePg('visibility gate on real embedded Postgres (synthetic)', () => {
  let ds: DataSource;
  let catalog: CatalogService;
  let favorites: FavoritesService;
  const seeded: Seeded[] = [];
  const catId: Record<string, string> = {};
  const catRow: Record<string, { slug: string; isActive: boolean } | null> = {};
  const port = Number(process.env.VGATE_PG_PORT ?? 55432);
  const password = process.env.VGATE_PG_PASSWORD ?? '';
  let owner: AuthedUser;
  let customer: AuthedUser;
  let otherVendor: AuthedUser;
  let admin: AuthedUser;

  const catIdOf = (k: CatKey): string =>
    k === 'missing'
      ? randomUUID()
      : k === 'garbage'
        ? 'not-a-uuid'
        : k === ''
          ? ''
          : catId[k];
  const catRowOf = (k: CatKey) =>
    k === 'missing' || k === 'garbage' || k === '' ? null : catRow[k];

  beforeAll(async () => {
    // Embedded Postgres is started by the disposable workflow
    // (ESM-only package cannot load inside Jest CJS); synthetic
    // credentials arrive via env, database is throwaway.
    if (!password) throw new Error('VGATE_PG_PASSWORD is required');
    ds = new DataSource({
      type: 'postgres',
      host: '127.0.0.1',
      port,
      username: 'vgate',
      password,
      database: 'vgate',
      entities: ALL_ENTITIES,
      synchronize: true,
      logging: false,
    });
    await ds.initialize();

    const users = ds.getRepository(User);
    const mkUser = async (role: string) =>
      users.save(
        users.create({
          fullName: `vgate-${role}-${randomUUID().slice(0, 8)}`,
          passwordHash: 'synthetic-not-a-credential',
          role: role as User['role'],
        }),
      );
    const ownerRow = await mkUser('vendor');
    const customerRow = await mkUser('customer');
    const otherRow = await mkUser('vendor');
    const adminRow = await mkUser('admin');
    const asCaller = (u: User): AuthedUser => ({
      id: u.id,
      sub: u.id,
      phone: null,
      role: u.role,
    });
    owner = asCaller(ownerRow);
    customer = asCaller(customerRow);
    otherVendor = asCaller(otherRow);
    admin = asCaller(adminRow);

    const cats = ds.getRepository(Category);
    const catDefs: Array<[string, string, boolean]> = [
      ['rest', 'restaurants', true],
      ['rest2', 'groceries', true],
      ['pharm', 'pharmacies', true],
      ['gov', 'government', true],
      ['news', 'news', true],
      ['disabled', 'disabled-section', false],
    ];
    for (const [key, slug, isActive] of catDefs) {
      const row = await cats.save(
        cats.create({ nameAr: `قسم ${key}`, slug, isActive }),
      );
      catId[key] = row.id;
      catRow[key] = { slug, isActive };
    }

    const vendors = ds.getRepository(Vendor);
    const products = ds.getRepository(Product);
    for (let i = 0; i < CASES.length; i++) {
      const c = CASES[i];
      const v = await vendors.save(
        vendors.create({
          ownerId: ownerRow.id,
          nameAr: `نشاط ${c.label}`,
          categoryId: catIdOf(c.vCat),
          status: c.status as Vendor['status'],
          activityFrozen: c.frozen,
          activationState: c.activation,
          trialEndsAt: c.trialEndsAt,
          pendingTerms: c.pendingTerms as Vendor['pendingTerms'],
        }),
      );
      const p = await products.save(
        products.create({
          vendorId: v.id,
          categoryId: catIdOf(c.pCat),
          nameAr: `vgate-${i}-x منتج ${c.label}`,
          price: 10,
          stock: 5,
          quantityType: 'open',
          isAvailable: true,
        }),
      );
      const vendorGateRow = {
        status: c.status,
        categoryId: catIdOf(c.vCat),
        activityFrozen: c.frozen,
        activationState: c.activation,
        trialEndsAt: c.trialEndsAt,
        pendingTerms: c.pendingTerms,
      };
      seeded.push({
        c,
        vendorId: v.id,
        productId: p.id,
        jsProduct: publicProductVisible(
          { categoryId: catIdOf(c.pCat) },
          vendorGateRow,
          catRowOf(c.vCat),
          catRowOf(c.pCat),
          TODAY,
        ),
        jsVendorPin: publicVendorVisible(
          vendorGateRow,
          catRowOf(c.vCat),
          TODAY,
          {
            allowPending: true,
          },
        ),
        jsVendorList: publicVendorVisible(
          vendorGateRow,
          catRowOf(c.vCat),
          TODAY,
        ),
      });
    }

    favorites = new FavoritesService(
      ds.getRepository(Favorite),
      ds.getRepository(Vendor),
      ds.getRepository(Product),
      ds.getRepository(Category),
      ds,
    );
    catalog = new CatalogService(
      {} as never,
      ds.getRepository(Category),
      ds.getRepository(Vendor),
      ds.getRepository(Product),
      ds.getRepository(User),
      ds.getRepository(Notification),
      ds.getRepository(AuditLog),
      ds.getRepository(Subscription),
      ds.getRepository(SubscriptionPlan),
      ds.getRepository(BookableResource),
      ds,
      {} as never,
      {} as never,
      favorites,
      { watchingIds: () => Promise.resolve([]) } as never,
    );
    console.log(
      `VGATE seeded cases=${seeded.length} jsVisible=${seeded.filter((s) => s.jsProduct).length} todayCairo=${TODAY}`,
    );
  }, 300_000);

  afterAll(async () => {
    if (ds?.isInitialized) await ds.destroy();
  }, 120_000);

  const rawSqlVisibility = async (
    timeZone: string,
  ): Promise<Map<string, boolean>> => {
    const client = new Client({
      host: '127.0.0.1',
      port,
      user: 'vgate',
      password,
      database: 'vgate',
    });
    await client.connect();
    try {
      await client.query(`SET TIME ZONE '${timeZone}'`);
      const res = await client.query(
        `SELECT p.id AS id, (${publicProductVisibilitySql()}) AS vis ` +
          `FROM products p LEFT JOIN vendors v ON v.id = p."vendorId"`,
      );
      return new Map(
        res.rows.map((r: any) => [r.id as string, r.vis === true]),
      );
    } finally {
      await client.end();
    }
  };

  it.each(['UTC', 'Pacific/Honolulu', 'Pacific/Auckland'])(
    'raw SQL gate == JS gate row-by-row (session TZ %s)',
    async (tz) => {
      const sql = await rawSqlVisibility(tz);
      const mismatches = seeded
        .filter((s) => sql.get(s.productId) !== s.jsProduct)
        .map(
          (s) => `${s.c.label}: js=${s.jsProduct} sql=${sql.get(s.productId)}`,
        );
      console.log(
        `VGATE raw-sql tz=${tz} rows=${seeded.length} mismatches=${mismatches.length}`,
      );
      expect(mismatches).toEqual([]);
    },
    120_000,
  );

  it('listProducts (guest, per-vendor) == JS gate', async () => {
    const mismatches: string[] = [];
    for (const s of seeded) {
      const rows = await catalog.listProducts(s.vendorId, undefined, {
        limit: 10,
      });
      const present = rows.some((r: any) => r.id === s.productId);
      if (present !== s.jsProduct)
        mismatches.push(`${s.c.label}: js=${s.jsProduct} list=${present}`);
    }
    console.log(
      `VGATE listProducts rows=${seeded.length} mismatches=${mismatches.length}`,
    );
    expect(mismatches).toEqual([]);
  }, 180_000);

  it('listVendorProducts (guest) == JS gate', async () => {
    const mismatches: string[] = [];
    for (const s of seeded) {
      const rows = await catalog.listVendorProducts(s.vendorId, undefined, {
        limit: 10,
      });
      const present = rows.some((r: any) => r.id === s.productId);
      if (present !== s.jsProduct)
        mismatches.push(`${s.c.label}: js=${s.jsProduct} list=${present}`);
    }
    console.log(
      `VGATE listVendorProducts rows=${seeded.length} mismatches=${mismatches.length}`,
    );
    expect(mismatches).toEqual([]);
  }, 180_000);

  it('getProduct (guest) == JS gate, never 500', async () => {
    const mismatches: string[] = [];
    for (const s of seeded) {
      let present = false;
      let err = '';
      try {
        const row: any = await catalog.getProduct(s.productId, undefined);
        present = row?.id === s.productId;
      } catch (e: any) {
        err = `${e?.status ?? ''} ${e?.message ?? e}`;
        present = false;
        if (e?.status !== 404) err = `NON404 ${err}`;
        else err = '';
      }
      if (present !== s.jsProduct || err)
        mismatches.push(
          `${s.c.label}: js=${s.jsProduct} get=${present} ${err}`,
        );
    }
    console.log(
      `VGATE getProduct rows=${seeded.length} mismatches=${mismatches.length}`,
    );
    expect(mismatches).toEqual([]);
  }, 180_000);

  it('comparePrices == JS gate', async () => {
    const mismatches: string[] = [];
    for (let i = 0; i < seeded.length; i++) {
      const s = seeded[i];
      const rows: any = await catalog.comparePrices(`vgate-${i}-x`, {
        limit: 10,
      });
      const present = rows.some((r: any) => r.productId === s.productId);
      if (present !== s.jsProduct)
        mismatches.push(`${s.c.label}: js=${s.jsProduct} compare=${present}`);
    }
    console.log(
      `VGATE comparePrices rows=${seeded.length} mismatches=${mismatches.length}`,
    );
    expect(mismatches).toEqual([]);
  }, 180_000);

  it('searchDrugs == JS gate AND pharmacy section', async () => {
    const mismatches: string[] = [];
    for (let i = 0; i < seeded.length; i++) {
      const s = seeded[i];
      const rows: any = await catalog.searchDrugs(`vgate-${i}-x`, {
        limit: 10,
      });
      const present = rows.some((r: any) => r.id === s.productId);
      const expected = s.jsProduct && s.c.vCat === 'pharm';
      if (present !== expected)
        mismatches.push(`${s.c.label}: expected=${expected} drugs=${present}`);
    }
    console.log(
      `VGATE searchDrugs rows=${seeded.length} mismatches=${mismatches.length}`,
    );
    expect(mismatches).toEqual([]);
  }, 180_000);

  it('favorites pin (customer, product) == JS gate; pin (vendor) == vendor gate allowPending', async () => {
    const mismatches: string[] = [];
    for (const s of seeded) {
      let pinned = false;
      let err = '';
      try {
        await favorites.pin(
          customer.id,
          { targetType: 'product', targetId: s.productId },
          customer,
        );
        pinned = true;
      } catch (e: any) {
        if (e?.status !== 404) err = `NON404 ${e?.status} ${e?.message}`;
      }
      if (pinned !== s.jsProduct || err)
        mismatches.push(
          `product ${s.c.label}: js=${s.jsProduct} pin=${pinned} ${err}`,
        );
    }
    for (const s of seeded) {
      let pinned = false;
      let err = '';
      try {
        await favorites.pin(
          customer.id,
          { targetType: 'vendor', targetId: s.vendorId },
          customer,
        );
        pinned = true;
      } catch (e: any) {
        if (e?.status !== 404) err = `NON404 ${e?.status} ${e?.message}`;
      }
      if (pinned !== s.jsVendorPin || err)
        mismatches.push(
          `vendor ${s.c.label}: js=${s.jsVendorPin} pin=${pinned} ${err}`,
        );
    }
    console.log(
      `VGATE favorites-pin rows=${seeded.length * 2} mismatches=${mismatches.length}`,
    );
    expect(mismatches).toEqual([]);
  }, 180_000);

  it('favorites listMine (customer) == JS gates', async () => {
    const favs = ds.getRepository(Favorite);
    for (const s of seeded) {
      await favs.save(
        favs.create({
          userId: otherVendor.id,
          targetType: 'product',
          targetId: s.productId,
        }),
      );
      await favs.save(
        favs.create({
          userId: otherVendor.id,
          targetType: 'vendor',
          targetId: s.vendorId,
        }),
      );
    }
    const mine: any = await favorites.listMine(otherVendor.id, otherVendor);
    const prodIds = new Set((mine.products ?? []).map((p: any) => p.id));
    const vendIds = new Set((mine.vendors ?? []).map((v: any) => v.id));
    const mismatches: string[] = [];
    for (const s of seeded) {
      if (prodIds.has(s.productId) !== s.jsProduct)
        mismatches.push(
          `product ${s.c.label}: js=${s.jsProduct} listMine=${prodIds.has(s.productId)}`,
        );
      if (vendIds.has(s.vendorId) !== s.jsVendorList)
        mismatches.push(
          `vendor ${s.c.label}: js=${s.jsVendorList} listMine=${vendIds.has(s.vendorId)}`,
        );
    }
    console.log(
      `VGATE favorites-listMine rows=${seeded.length * 2} mismatches=${mismatches.length}`,
    );
    expect(mismatches).toEqual([]);
  }, 180_000);

  it('roles: owner/admin privileged, guest/customer/other-vendor public', async () => {
    const labels = [
      'base-visible',
      'frozen',
      'fee-due-unpaid',
      'status-pending',
      'pcat-government',
    ];
    const subset = seeded.filter((s) => labels.includes(s.c.label));
    const callers: Array<[string, AuthedUser | undefined, boolean]> = [
      ['guest', undefined, false],
      ['customer', customer, false],
      ['other-vendor', otherVendor, false],
      ['owner', owner, true],
      ['admin', admin, true],
    ];
    const mismatches: string[] = [];
    let checks = 0;
    for (const s of subset) {
      for (const [role, caller, privileged] of callers) {
        const expected = privileged ? true : s.jsProduct;
        // listVendorProducts
        checks++;
        const lvp = await catalog.listVendorProducts(s.vendorId, caller, {
          limit: 10,
        });
        if (lvp.some((r: any) => r.id === s.productId) !== expected)
          mismatches.push(`listVendorProducts ${role} ${s.c.label}`);
        // listProducts with vendor filter
        checks++;
        const lp = await catalog.listProducts(s.vendorId, caller, {
          limit: 10,
        });
        if (lp.some((r: any) => r.id === s.productId) !== expected)
          mismatches.push(`listProducts ${role} ${s.c.label}`);
        // getProduct
        checks++;
        let got = false;
        try {
          const row: any = await catalog.getProduct(s.productId, caller);
          got = row?.id === s.productId;
        } catch (e: any) {
          if (e?.status !== 404)
            mismatches.push(
              `getProduct ${role} ${s.c.label} NON404 ${e?.status} ${e?.message}`,
            );
        }
        if (got !== expected)
          mismatches.push(`getProduct ${role} ${s.c.label}`);
        // favorites pin (auth required at controller; guest n/a here)
        if (caller) {
          checks++;
          let pinned = false;
          try {
            await favorites.pin(
              caller.id,
              { targetType: 'product', targetId: s.productId },
              caller,
            );
            pinned = true;
          } catch (e: any) {
            if (e?.status !== 404)
              mismatches.push(
                `pin ${role} ${s.c.label} NON404 ${e?.status} ${e?.message}`,
              );
          }
          if (pinned !== expected) mismatches.push(`pin ${role} ${s.c.label}`);
        }
      }
    }
    // listProducts global: admin sees frozen row, guest does not.
    const frozen = seeded.find((s) => s.c.label === 'frozen')!;
    const adminGlobal = await catalog.listProducts(undefined, admin, {
      limit: 100,
    });
    checks++;
    if (!adminGlobal.some((r: any) => r.id === frozen.productId))
      mismatches.push('listProducts global admin missing frozen');
    const guestGlobal = await catalog.listProducts(undefined, undefined, {
      limit: 100,
    });
    checks++;
    if (guestGlobal.some((r: any) => r.id === frozen.productId))
      mismatches.push('listProducts global guest sees frozen');
    console.log(`VGATE roles checks=${checks} mismatches=${mismatches.length}`);
    expect(mismatches).toEqual([]);
  }, 300_000);
});
