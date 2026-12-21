// ULTIMATE-PERF (2026-12-12) — measured local bottlenecks, fixed:
// 1) healMergedAdsActivity's promise queue serialized every
//    GET /vendors behind every earlier heal (~10-17 rps ceiling at
//    any concurrency). Now single-flight + 30s TTL (DS-keyed),
//    force for boot/reset.
// 2) listVendors/listProducts loaded the whole table and paginated
//    in JS; now SQL gate + LIMIT/OFFSET on the plain paths.
// 3) pg pool checkout timeout surfaced as 500; now 503+Retry-After.
import * as fs from 'fs';
import type { DataSource } from 'typeorm';
import type { ArgumentsHost } from '@nestjs/common';
import * as path from 'path';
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
import {
  LoggingExceptionFilter,
  isPoolCheckoutTimeout,
} from './http-exception-filter';

function countingDs() {
  const target = {
    id: 'v-cls',
    nameAr: MERGED_ADS_ACTIVITY_NAME,
    categoryId: 'cat-cls',
    commissionPercent: 0,
    commissionExplicit: true,
    revenueModel: 'commission',
    pendingTerms: null,
  };
  let catLookups = 0;
  type VendorRow = typeof target;
  type MockRepo =
    | {
        findOne: () => Promise<{ id: string; slug: string }>;
      }
    | {
        find: (q: { where?: { nameAr?: unknown } }) => Promise<VendorRow[]>;
        findOne: () => Promise<VendorRow>;
        create: (x: VendorRow) => VendorRow;
        save: (x: VendorRow) => Promise<VendorRow>;
      }
    | { findOne: () => Promise<{ id: string; role: string }> }
    | {
        find: () => Promise<never[]>;
        delete: () => Promise<undefined>;
      }
    | { delete: () => Promise<undefined> };
  const repos = new Map<unknown, MockRepo>([
    [
      Category,
      {
        findOne: (): Promise<{ id: string; slug: string }> => {
          catLookups += 1;
          return Promise.resolve({ id: 'cat-cls', slug: 'classifieds' });
        },
      },
    ],
    [
      Vendor,
      {
        find: (q: { where?: { nameAr?: unknown } }): Promise<VendorRow[]> =>
          Promise.resolve(typeof q.where?.nameAr === 'string' ? [target] : []),
        findOne: (): Promise<VendorRow> => Promise.resolve(target),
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
  return {
    ds: {
      getRepository: (e: unknown): MockRepo | undefined => repos.get(e),
    } as unknown as DataSource,
    lookups: () => catLookups,
  };
}

describe('ultimate-perf: healMergedAdsActivity single-flight + TTL', () => {
  it('20 concurrent calls share ONE heal run (no serial queue)', async () => {
    const { ds, lookups } = countingDs();
    const rs = (await Promise.all(
      Array.from({ length: 20 }, () => healMergedAdsActivity(ds)),
    )) as { keptId: string }[];
    expect(lookups()).toBe(1);
    expect(rs.every((r) => r.keptId === 'v-cls')).toBe(true);
  });

  it('sequential calls inside the TTL do not re-query', async () => {
    const { ds, lookups } = countingDs();
    await healMergedAdsActivity(ds);
    await healMergedAdsActivity(ds);
    await healMergedAdsActivity(ds);
    expect(lookups()).toBe(1);
  });

  it('force (boot/reset) always re-runs, even inside the TTL', async () => {
    const { ds, lookups } = countingDs();
    await healMergedAdsActivity(ds);
    await healMergedAdsActivity(ds, { force: true });
    expect(lookups()).toBe(2);
  });

  it('a different DataSource is never served another DS cache', async () => {
    const a = countingDs();
    const b = countingDs();
    await healMergedAdsActivity(a.ds);
    await healMergedAdsActivity(b.ds);
    expect(a.lookups()).toBe(1);
    expect(b.lookups()).toBe(1);
  });
});

describe('ultimate-perf: pool checkout timeout is 503, not 500', () => {
  it('recognises only the pg-pool checkout message', () => {
    expect(
      isPoolCheckoutTimeout(
        new Error('timeout exceeded when trying to connect'),
      ),
    ).toBe(true);
    expect(isPoolCheckoutTimeout(new Error('boom'))).toBe(false);
    expect(
      isPoolCheckoutTimeout('timeout exceeded when trying to connect'),
    ).toBe(false);
  });

  it('filter answers 503 + Retry-After with an Arabic busy message', () => {
    const filter = new LoggingExceptionFilter();
    const headers: Record<string, string> = {};
    let status = 0;
    let body: { statusCode: number; message: string } | undefined;
    const res = {
      setHeader: (k: string, v: string) => {
        headers[k] = v;
      },
      status: (s: number) => {
        status = s;
        return res;
      },
      json: (b: { statusCode: number; message: string }) => {
        body = b;
        return res;
      },
    };
    const host = {
      switchToHttp: () => ({
        getResponse: () => res,
        getRequest: () => ({ method: 'GET', url: '/products?limit=20' }),
      }),
    };
    const spy = jest
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    filter.catch(
      new Error('timeout exceeded when trying to connect'),
      host as unknown as ArgumentsHost,
    );
    spy.mockRestore();
    expect(status).toBe(503);
    expect(headers['Retry-After']).toBe('2');
    expect(body?.statusCode).toBe(503);
    expect(body?.message).toMatch(/[؀-ۿ]/);
  });
});

describe('ultimate-perf: DB pagination + indexes are wired', () => {
  const catalog = fs.readFileSync(
    path.join(__dirname, 'catalog', 'catalog.module.ts'),
    'utf-8',
  );
  const entities = fs.readFileSync(
    path.join(__dirname, 'entities.ts'),
    'utf-8',
  );
  const migration = fs.readFileSync(
    path.join(__dirname, '..', 'migrations', 'ultimate-perf-indexes.sql'),
    'utf-8',
  );

  it('vendor/product lists paginate in SQL on EVERY path', () => {
    // Catalog-extra P1-6 (2026-12-21) superseded the dbPage split:
    // q/from/to/openNow/nearest/favoritesFirst used to cancel the SQL
    // page and load the whole matching catalog into JS. Now the
    // filters/ordering/LIMIT are always SQL; no dbPage remains.
    expect(catalog).not.toContain('const dbPage');
    expect(catalog).not.toContain('paginateArray(');
    expect(catalog).toContain('qb.limit(pg.take).offset(pg.skip)');
  });

  it('index names match between entities and migration', () => {
    for (const name of [
      'IDX_uperf_vendors_status_created',
      'IDX_uperf_vendors_cat_status_created',
      'IDX_uperf_products_created',
      'IDX_uperf_products_vendor_created',
    ]) {
      expect(entities).toContain(name);
      expect(migration).toContain(name);
    }
    expect(migration).toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS');
  });
});
