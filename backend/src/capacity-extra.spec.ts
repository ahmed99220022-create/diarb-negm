// Capacity extra (2026-12-21): 6 P1 + 8 P2 from
// diarb-negm-adv-extra-capacity-2026-12-21.md. Behavioural tests for
// the pure/bounded pieces + source pins for the SQL/cap shapes that
// need a live DB to exercise (no DB here, no live load).
jest.mock('./people/people.module', () => ({
  PeopleService: class MockPeopleService {},
}));
import { readFileSync } from 'fs';
import { join } from 'path';
import { SubscriptionSchedulerService } from './people/subscription-scheduler.service';
import type { PeopleService } from './people/people.module';
import { resolveDbPoolConfig } from './scale/scale-config';
import { PublicResponseCache, cacheInvalidationPrefixes } from './http-cache';
import {
  REALTIME_SSE_MAX_CONNECTIONS_DEFAULT,
  REALTIME_SSE_MAX_BUFFERED_BYTES_DEFAULT,
} from './push/realtime-capacity';
import { HealthController } from './app.module';
import type { DataSource } from 'typeorm';

const src = (p: string) => readFileSync(join(__dirname, p), 'utf8');
const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

describe('capacity P1-1 scheduler lock-holder bound', () => {
  // Bound is 3 (minimum/default), not the old 2: the daily chain
  // nests outer daily-job + exclusive-task holders, so 2 left no
  // slot for the task after a hung zombie (5-minute queue, then
  // skipped that day). See resolveSchedulerLockSlots.
  async function peakHolders(): Promise<{ peak: number; order: unknown[] }> {
    const svc = new SubscriptionSchedulerService({} as PeopleService);
    let inFlight = 0;
    let peak = 0;
    const run = (n: number) =>
      svc.withDistributedLock(`t${n}`, async () => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await sleep(30);
        inFlight--;
        return n;
      });
    const results = await Promise.all([0, 1, 2, 3, 4].map(run));
    return { peak, order: results.map((r) => r.result) };
  }
  it('at most 3 concurrent lock holders per process (FIFO queue)', async () => {
    delete process.env.SCHEDULER_MAX_CONCURRENT_LOCKS;
    const { peak, order } = await peakHolders();
    expect(peak).toBe(3);
    expect(order).toEqual([0, 1, 2, 3, 4]);
  });
  it('SCHEDULER_MAX_CONCURRENT_LOCKS=1 or 2 is raised to the 3 minimum, never a self-deadlock', async () => {
    for (const v of ['1', '2']) {
      process.env.SCHEDULER_MAX_CONCURRENT_LOCKS = v;
      try {
        const { peak, order } = await peakHolders();
        expect(peak).toBe(3);
        expect(order).toEqual([0, 1, 2, 3, 4]);
      } finally {
        delete process.env.SCHEDULER_MAX_CONCURRENT_LOCKS;
      }
    }
  });
});

describe('capacity P2-3/P2-4 pool timeouts + P1-1 budget reserve', () => {
  it('lock_timeout and idle-in-transaction defaults are set, 0 disables', () => {
    const pool = resolveDbPoolConfig({});
    expect(pool.extra.lock_timeout).toBe(15000);
    expect(pool.extra.idle_in_transaction_session_timeout).toBe(300000);
    expect(pool.budget.schedulerLockReserve).toBe(3);
    const off = resolveDbPoolConfig({
      DB_LOCK_TIMEOUT_MS: '0',
      DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: '0',
    });
    expect(off.extra.lock_timeout).toBeUndefined();
    expect(off.extra.idle_in_transaction_session_timeout).toBeUndefined();
  });
  it('tiny pool warns about scheduler lock bound', () => {
    const pool = resolveDbPoolConfig({ DB_POOL_MAX: '2' });
    expect(pool.warnings.join(' ')).toMatch(/scheduler lock bound/);
  });
});

describe('capacity P2-6 selective cache invalidation', () => {
  it('order mutation drops commerce lists only, unknown clears all', () => {
    expect(cacheInvalidationPrefixes('/orders')).toEqual([
      '/products',
      '/vendors',
      '/resources',
    ]);
    expect(cacheInvalidationPrefixes('/admin/whatever')).toBeNull();
    const cache = new PublicResponseCache();
    const entry = {
      body: Buffer.from('x'),
      contentType: 'application/json',
      maxAgeSec: 60,
    };
    cache.set('/categories?', entry);
    cache.set('/products?limit=20', entry);
    cache.set('/vendors/abc?', entry);
    const dropped = cache.deleteByPrefixes(
      cacheInvalidationPrefixes('/orders')!,
    );
    expect(dropped).toBe(2);
    expect(cache.get('/categories?')).toBeDefined();
    expect(cache.get('/products?limit=20')).toBeUndefined();
  });
});

describe('capacity P2-8 SSE defaults bound worst-case buffering', () => {
  it('1000 connections x 64KiB = 62.5MiB', () => {
    expect(REALTIME_SSE_MAX_CONNECTIONS_DEFAULT).toBe(1000);
    expect(REALTIME_SSE_MAX_BUFFERED_BYTES_DEFAULT).toBe(65536);
    expect(
      REALTIME_SSE_MAX_CONNECTIONS_DEFAULT *
        REALTIME_SSE_MAX_BUFFERED_BYTES_DEFAULT,
    ).toBe(1000 * 65536);
  });
});

describe('capacity P2-7 health/ready single-flight', () => {
  it('concurrent polls share one ping; verdict cached 5s', async () => {
    let queries = 0;
    const ds = {
      query: async () => {
        queries++;
        await sleep(20);
        return [{ '?column?': 1 }];
      },
    } as unknown as DataSource;
    const c = new HealthController(ds);
    const out = await Promise.all([c.ready(), c.ready(), c.ready()]);
    expect(out.every((r) => r.status === 'ready')).toBe(true);
    expect(queries).toBe(1);
    await c.ready();
    expect(queries).toBe(1);
  });
});

describe('capacity source pins (DB-bound shapes)', () => {
  it('P1-2 bell read never sweeps; cleanup is SQL anti-join batched', () => {
    const people = src('people/people.module.ts');
    const list = people.slice(people.indexOf('async listNotifications('));
    expect(list.slice(0, 2000)).not.toContain('cleanupOrphanNotifications');
    expect(people).toContain('NOT EXISTS');
    expect(people).not.toContain('const all = await this.notifications.find()');
  });
  it('P1-3 catalog JS scans capped (stage4: pg.take max 500, stricter than old 5000 pin)', () => {
    const catalog = src('catalog/catalog.module.ts');
    // Stale pin: 'else qb.limit(5000)' was already absent at stage3
    // 0bd398d7; list scans go through parsePagination (max 500).
    expect(catalog).toContain('qb.limit(pg.take).offset(pg.skip)');
    expect(src('pagination.ts')).toContain('CATALOG_MAX_LIMIT = 500');
    expect(catalog).toContain('take: 5000');
    // Semantic-stage4 P2-S4-6b: bind the call sites — every
    // parsePagination call in catalog passes numeric default/max
    // limits <= 500 (a future maxLimit=5000 must fail here), and
    // parsePagination itself clamps above-ceiling arguments
    // (behavioural proof in semantic-stage4 spec).
    const calls = [...catalog.matchAll(/parsePagination\(([^)]*)\)/g)].map(
      (m) => m[1],
    );
    expect(calls.length).toBeGreaterThanOrEqual(5);
    for (const args of calls) {
      const nums = args
        .split(',')
        .slice(1)
        .map((a) => a.trim())
        .filter(Boolean);
      for (const n of nums) {
        expect(n).toMatch(/^\d+$/);
        expect(Number(n)).toBeLessThanOrEqual(500);
      }
    }
    // Negative: the same extraction catches a 5000 call site.
    const mutated = catalog + '\nconst x = parsePagination(opts, 100, 5000);';
    const bad = [...mutated.matchAll(/parsePagination\(([^)]*)\)/g)]
      .map((m) => m[1])
      .some((args) =>
        args
          .split(',')
          .slice(1)
          .some((a) => Number(a.trim()) > 500),
      );
    expect(bad).toBe(true);
  });
  it('P1-4 finance report scan cap + truncated flag; minimal filter loads', () => {
    const fin = src('finance/finance.module.ts');
    expect(fin).toContain('REPORT_SCAN_CAP = 20000');
    expect(fin).toContain('truncated: reportTruncated');
    expect(fin).not.toContain(
      'this.vendors.find(),\n        this.users.find()',
    );
  });
  it('P1-5 myOrders capped + batched history In(...)', () => {
    const ops = src('ops/ops.module.ts');
    expect(ops).toContain('MY_ORDERS_CAP = 500');
    expect(ops).toContain('where: { orderId: In(chunk) }');
  });
  it('P1-6 email send runs after advisory release', () => {
    const auth = src('auth/auth.module.ts');
    expect(auth).toContain('return async () => {');
    expect(auth).toContain('await this.mailer.sendActivationCode(');
    const lock = auth.slice(
      auth.indexOf('private async withEmailCodeLock'),
      auth.indexOf('private canonicalInbox'),
    );
    expect(lock.indexOf('pg_advisory_unlock')).toBeLessThan(
      lock.indexOf('afterRelease()'),
    );
  });
  it('P2-1 trigram migration in chain; P2-2 backup keyset, no OFFSET walk', () => {
    const runAll = readFileSync(
      join(__dirname, '..', 'migrations', 'run-all.sh'),
      'utf8',
    );
    expect(runAll).toContain('capacity-extra-indexes.sql');
    const mig = readFileSync(
      join(__dirname, '..', 'migrations', 'capacity-extra-indexes.sql'),
      'utf8',
    );
    // pg_trgm extension creation lives in the transactional prep
    // file (adv5-backup P2-7 split), chained before the indexes.
    const prep = readFileSync(
      join(__dirname, '..', 'migrations', 'capacity-extra-prep.sql'),
      'utf8',
    );
    expect(runAll).toContain('capacity-extra-prep.sql');
    expect(prep).toContain('CREATE EXTENSION IF NOT EXISTS pg_trgm');
    expect(mig).toContain('gin_trgm_ops');
    const backup = src('backup/backup.service.ts');
    expect(backup).not.toContain('LIMIT $1 OFFSET $2');
    expect(backup).toContain('keyset pagination');
  });
  it('P2-5 trial-wording heal fetches only candidate rows', () => {
    const catalog = src('catalog/catalog.module.ts');
    expect(catalog).toContain("Like('%تجريب%')");
    expect(catalog).not.toContain(
      'for (const p of await this.products.find())',
    );
  });
});
