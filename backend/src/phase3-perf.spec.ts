// PHASE3-PERF (Team A, candidate 8b01643) — auth/vendors perf fixes:
// 1) guard user+session+logout-nonce in ONE join query,
// 2) listVendors resolves effectivePermissions once (was twice),
// 3) public cache: canonical key, true LRU, gzip bytes accounted,
//    single-flight coalescing of concurrent misses.
// Live before/after query counts + bench: perf-evidence/PHASE3A-REPORT.md
import * as http from 'http';
import { createRequire } from 'module';

type ExpressRes = {
  json: (body: unknown) => void;
  status: (code: number) => { json: (body: unknown) => void };
};
type ExpressApp = {
  set: (key: string, value: unknown) => void;
  use: (mw: unknown) => void;
  get: (
    path: string,
    handler: (req: unknown, res: ExpressRes) => Promise<void>,
  ) => void;
  listen: (port: number, host: string) => http.Server;
};
const requireModule = createRequire(__filename);
const express = requireModule('express') as () => ExpressApp;
import { loadGuardAuthRows } from './common';
import type { DataSource } from 'typeorm';
import { hashLogoutNonce } from './auth/logout-nonce';
import { CatalogService } from './catalog/catalog.module';
import { Employee, RoleEntity, User } from './entities';
import {
  httpPerfMiddleware,
  PublicResponseCache,
  normalizeCacheKey,
} from './http-cache';

const UID = '11111111-1111-4111-8111-111111111111';
const SID = '22222222-2222-4222-8222-222222222222';

describe('phase3-perf: guard single join query', () => {
  it('one query returns user+session+nonce; loLive honours sid binding', async () => {
    let queries = 0;
    const row = {
      u_id: UID,
      u_status: 'active',
      u_tokenVersion: 3,
      u_mustChangePassword: false,
      u_role: 'customer',
      u_emailVerified: true,
      u_phoneVerified: false,
      u_phone: '01000000003',
      s_id: SID as string | null,
      s_userId: UID,
      s_revokedAt: null,
      s_expiresAt: new Date('9999-12-31'),
      s_stepUpRequired: false,
      s_authTimeAt: null,
      s_createdAt: new Date(),
      s_lastUsedAt: null,
      n_id: 'n-1',
      n_userId: UID,
      n_sessionId: SID,
      n_revokedAt: null as Date | null,
    };
    const ds = {
      driver: {},
      options: {},
      query: () => {
        queries += 1;
        return Promise.resolve([row]);
      },
    };
    const gate = await loadGuardAuthRows(ds as unknown as DataSource, {
      sub: UID,
      phone: null,
      role: 'customer',
      tv: 3,
      typ: 'access',
      sid: SID,
      lo: 'nonce-value',
    });
    expect(queries).toBe(1);
    expect(gate.user?.tokenVersion).toBe(3);
    expect(gate.session?.id).toBe(SID);
    expect(gate.loLive).toBe(true);

    // Nonce bound to a DIFFERENT session must not validate.
    row.n_sessionId = '33333333-3333-4333-8333-333333333333';
    const gate2 = await loadGuardAuthRows(ds as unknown as DataSource, {
      sub: UID,
      phone: null,
      role: 'customer',
      typ: 'access',
      sid: SID,
      lo: 'x',
    });
    expect(gate2.loLive).toBe(false);

    // Revoked nonce / missing session map through faithfully.
    row.n_sessionId = SID;
    row.n_revokedAt = new Date();
    row.s_id = null;
    const gate3 = await loadGuardAuthRows(ds as unknown as DataSource, {
      sub: UID,
      phone: null,
      role: 'customer',
      typ: 'access',
      sid: SID,
      lo: 'x',
    });
    expect(gate3.loLive).toBe(false);
    expect(gate3.session).toBeNull();
  });

  it('non-UUID sub resolves to no user without touching the DB', async () => {
    let queries = 0;
    const ds = {
      driver: {},
      options: {},
      query: () => {
        queries += 1;
        return Promise.resolve([]);
      },
    };
    const gate = await loadGuardAuthRows(ds as unknown as DataSource, {
      sub: 'not-a-uuid',
      phone: null,
      role: 'admin',
      typ: 'access',
      sid: SID,
    });
    expect(gate.user).toBeNull();
    expect(queries).toBe(0);
  });

  it('hash passed to the join is the stored nonce hash, never raw lo', async () => {
    let params: unknown[] = [];
    const ds = {
      driver: {},
      options: {},
      query: (_sql: string, p: unknown[]) => {
        params = p;
        return Promise.resolve([]);
      },
    };
    await loadGuardAuthRows(ds as unknown as DataSource, {
      sub: UID,
      phone: null,
      role: 'customer',
      typ: 'access',
      sid: SID,
      lo: 'raw-lo-secret',
    });
    expect(params[2]).toBe(hashLogoutNonce('raw-lo-secret'));
    expect(params).not.toContain('raw-lo-secret');
  });
});

describe('phase3-perf: listVendors effectivePermissions once', () => {
  it('authenticated list runs employee/counts/roles exactly once', async () => {
    let employeeLoads = 0;
    let countQueries = 0;
    let roleLoads = 0;
    const me = {
      id: UID,
      role: 'customer',
      status: 'active',
      customRoleId: null,
      scopeVendorId: null,
    };
    const repos: Record<
      string,
      {
        findOne?: () => Promise<unknown>;
        find?: () => Promise<unknown[]>;
      }
    > = {
      [User.name]: { findOne: () => Promise.resolve(me) },
      [Employee.name]: {
        findOne: () => {
          employeeLoads += 1;
          return Promise.resolve(null);
        },
      },
      [RoleEntity.name]: {
        find: () => {
          roleLoads += 1;
          return Promise.resolve([]);
        },
        findOne: () => Promise.resolve(null),
      },
    };
    type Qb = {
      andWhere: () => Qb;
      orderBy: () => Qb;
      addOrderBy: () => Qb;
      limit: () => Qb;
      offset: () => Qb;
      getMany: () => Promise<unknown[]>;
    };
    const svc = Object.create(CatalogService.prototype) as Omit<
      CatalogService,
      'ds' | 'users' | 'vendors' | 'favorites' | 'people' | 'subs' | 'plans'
    > & {
      ds: {
        getRepository: (e: { name: string }) => {
          findOne?: () => Promise<unknown>;
          find?: () => Promise<unknown[]>;
        };
        query: (sql: string) => Promise<unknown[]>;
      };
      users: { findOne: () => Promise<typeof me> };
      vendors: {
        createQueryBuilder: () => Qb;
        find: () => Promise<unknown[]>;
      };
      favorites: {
        favoriteIds: () => Promise<{ vendors: never[]; products: never[] }>;
      };
      people: {
        subscriptionSummariesWithContextFor: () => Promise<{
          summaries: Record<string, never>;
          ctx: null;
        }>;
      };
      subs: Record<string, never>;
      plans: Record<string, never>;
    };
    svc.ds = {
      getRepository: (e: { name: string }) =>
        repos[e.name] ?? {
          findOne: () => Promise.resolve(null),
          find: () => Promise.resolve([]),
        },
      query: (sql: string) => {
        if (sql.includes('count(*)')) {
          countQueries += 1;
          return Promise.resolve([{ av: '0', sv: '0', ac: '0', sc: '0' }]);
        }
        return Promise.resolve([]); // liveVendorIdsFor UNION
      },
    };
    svc.users = { findOne: () => Promise.resolve(me) };
    const qb: Qb = {
      andWhere: () => qb,
      orderBy: () => qb,
      addOrderBy: () => qb,
      limit: () => qb,
      offset: () => qb,
      getMany: () => Promise.resolve([]),
    };
    svc.vendors = {
      createQueryBuilder: () => qb,
      find: () => Promise.resolve([]),
    };
    svc.favorites = {
      favoriteIds: () => Promise.resolve({ vendors: [], products: [] }),
    };
    svc.people = {
      subscriptionSummariesWithContextFor: () =>
        Promise.resolve({
          summaries: {},
          ctx: null,
        }),
    };
    svc.subs = {};
    svc.plans = {};
    const rows = await svc.listVendors(
      undefined,
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      { id: UID, sub: UID, role: 'customer', phone: null },
      false,
      { limit: '100' },
    );
    expect(rows).toEqual([]);
    // Was 2 of each before PHASE3-PERF (maySeeNonApproved + scoped append).
    expect(employeeLoads).toBe(1);
    expect(countQueries).toBe(1);
    expect(roleLoads).toBe(1);
  });
});

describe('phase3-perf: public cache', () => {
  it('canonical key: param order does not fragment the cache', () => {
    expect(normalizeCacheKey('/vendors', 'limit=100&offset=0')).toBe(
      normalizeCacheKey('/vendors', 'offset=0&limit=100'),
    );
    expect(normalizeCacheKey('/vendors', 'limit=100')).not.toBe(
      normalizeCacheKey('/vendors', 'limit=20'),
    );
    expect(normalizeCacheKey('/vendors', '')).toBe('/vendors?');
  });

  it('LRU: a hit refreshes recency; cold entry evicts first', () => {
    const cache = new PublicResponseCache(2, 10_000, () => 1_000_000);
    const put = (k: string) =>
      cache.set(k, {
        body: Buffer.alloc(100),
        contentType: 'application/json',
        maxAgeSec: 30,
      });
    put('a');
    put('b');
    expect(cache.get('a')).toBeTruthy(); // a now most-recent
    put('c'); // evicts b (coldest), not a
    expect(cache.get('a')).toBeTruthy();
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('c')).toBeTruthy();
  });

  it('gzip bytes count toward the size bound', () => {
    const cache = new PublicResponseCache(10, 250, () => 1_000_000);
    cache.set('a', {
      body: Buffer.alloc(100),
      contentType: 'application/json',
      maxAgeSec: 30,
    });
    cache.set('b', {
      body: Buffer.alloc(100),
      contentType: 'application/json',
      maxAgeSec: 30,
    });
    // a: 100 body + 100 gzip = 200; total 300 > 250 -> oldest (a) evicted
    // only if gzip bytes are accounted (before: total stayed 200).
    cache.setGzipped('a', Buffer.alloc(100));
    expect(cache.size).toBe(1);
    expect(cache.get('b')).toBeTruthy();
  });

  it('single-flight: concurrent misses run the handler once', async () => {
    let calls = 0;
    const app = express();
    app.set('etag', false);
    app.use(httpPerfMiddleware());
    app.get('/vendors', async (_req: unknown, res: ExpressRes) => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 250));
      res.json([{ id: calls }]);
    });
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((r) => server.on('listening', r));
    const address = server.address();
    const port =
      typeof address === 'object' && address !== null ? address.port : 0;
    const get = () =>
      new Promise<{ status: number; body: string; xcache?: string }>(
        (resolve, reject) => {
          http
            .get(
              { host: '127.0.0.1', port, path: '/vendors?limit=100&offset=0' },
              (res) => {
                const chunks: Buffer[] = [];
                res.on('data', (c) => chunks.push(c as Buffer));
                res.on('end', () =>
                  resolve({
                    status: res.statusCode ?? 0,
                    body: Buffer.concat(chunks).toString(),
                    xcache: res.headers['x-cache'] as string,
                  }),
                );
              },
            )
            .on('error', reject);
        },
      );
    try {
      const results = await Promise.all([get(), get(), get(), get(), get()]);
      expect(calls).toBe(1);
      for (const r of results) {
        expect(r.status).toBe(200);
        expect(r.body).toBe('[{"id":1}]');
      }
      expect(results.filter((r) => r.xcache === 'HIT')).toHaveLength(4);
      // Reordered params hit the same entry.
      const reordered = await new Promise<string>((resolve, reject) => {
        http
          .get(
            { host: '127.0.0.1', port, path: '/vendors?offset=0&limit=100' },
            (res) => {
              res.resume();
              res.on('end', () => resolve(String(res.headers['x-cache'])));
            },
          )
          .on('error', reject);
      });
      expect(reordered).toBe('HIT');
      expect(calls).toBe(1);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('single-flight: leader failure wakes waiters (no hang, no cache poison)', async () => {
    let calls = 0;
    const app = express();
    app.set('etag', false);
    app.use(httpPerfMiddleware());
    app.get('/vendors', async (_req: unknown, res: ExpressRes) => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 100));
      if (calls === 1) {
        res.status(500).json({ message: 'boom' });
        return;
      }
      res.json([{ id: calls }]);
    });
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((r) => server.on('listening', r));
    const address = server.address();
    const port =
      typeof address === 'object' && address !== null ? address.port : 0;
    const get = () =>
      new Promise<number>((resolve, reject) => {
        http
          .get({ host: '127.0.0.1', port, path: '/vendors' }, (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode ?? 0));
          })
          .on('error', reject);
      });
    try {
      const statuses = await Promise.all([get(), get(), get()]);
      // One leader 500; waiters proceed and succeed. Nobody hangs.
      expect(statuses.filter((s) => s === 500)).toHaveLength(1);
      expect(statuses.filter((s) => s === 200)).toHaveLength(2);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
