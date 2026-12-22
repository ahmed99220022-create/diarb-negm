// Stage5 DB P2 live proof (2026-12-22): REAL isolated PostgreSQL,
// synthetic only. The live cases run only when
// STAGE5_P2C_LIVE_PG_URL points at a local throwaway cluster
// (never :5432, never remote). Without it this file registers ONE
// explicit guard case instead of skipping (unit gate fails on any
// skipped test; a silent skip would also masquerade as coverage —
// the live proof is NOT RUN in that job and must be run with the
// env set, as in the 2026-12-22 p2c report).
import * as pg from 'pg';
import { MailerService } from './mail/mailer.service';
import { CatalogService } from './catalog/catalog.module';

// pg ships no types and @types/pg is not installed: typed slice.
interface PgPool {
  query(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: Array<Record<string, unknown>> }>;
  end(): Promise<void>;
}
const PoolCtor = (
  pg as unknown as {
    Pool: new (config: { connectionString: string; max: number }) => PgPool;
  }
).Pool;

const URL_ = process.env.STAGE5_P2C_LIVE_PG_URL;
if (!URL_) {
  describe('stage5 P2 live PG proof (not configured)', () => {
    it('live cases NOT RUN here: STAGE5_P2C_LIVE_PG_URL unset', () => {
      expect(URL_).toBeUndefined();
    });
  });
}
const describeLive = (URL_ ? describe : () => undefined) as typeof describe;

describeLive('stage5 P2 live PG proof', () => {
  let pool: PgPool;
  type Q = (sql: string, params?: unknown[]) => Promise<unknown>;
  const realQuery: Q = async (sql, params) =>
    (await pool.query(sql, params)).rows;
  const dsWith = (query: Q) => ({ query, isInitialized: true });
  // Bare instance: prototype methods only, ds injected below; the
  // full constructor needs the whole Nest graph.
  const bareCatalog = (): CatalogService => {
    const o: object = {};
    Object.setPrototypeOf(o, CatalogService.prototype);
    return o as CatalogService;
  };
  const reserve = (svc: MailerService, email: string) =>
    (
      svc as unknown as {
        reserveMailQuota: (e: string) => Promise<() => Promise<void>>;
      }
    ).reserveMailQuota(email);
  const counter = async (fragment: string): Promise<number | null> => {
    const rows = (await realQuery(
      `SELECT (value->>'n')::int AS n FROM app_config WHERE key LIKE $1`,
      [`%${fragment}%`],
    )) as Array<{ n: number }>;
    return rows.length ? Number(rows[0].n) : null;
  };

  beforeAll(async () => {
    const u = new URL(URL_!);
    if (
      !['127.0.0.1', 'localhost'].includes(u.hostname) ||
      (u.port || '5432') === '5432'
    ) {
      throw new Error('live proof refuses non-local or shared :5432 PG');
    }
    pool = new PoolCtor({ connectionString: URL_!, max: 25 });
    await realQuery(`DROP TABLE IF EXISTS bookings`);
    await realQuery(`DROP TABLE IF EXISTS app_config`);
    await realQuery(
      `CREATE TABLE app_config (
         id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
         key varchar NOT NULL UNIQUE,
         value jsonb NOT NULL,
         description varchar NULL,
         "updatedAt" timestamptz NOT NULL DEFAULT now())`,
    );
    await realQuery(
      `CREATE TABLE bookings (
         id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
         "productId" uuid NULL,
         "extraProductIds" jsonb NOT NULL DEFAULT '[]'::jsonb)`,
    );
  });
  afterAll(async () => {
    await pool?.end();
  });
  beforeEach(async () => {
    await realQuery(`TRUNCATE app_config, bookings`);
    delete process.env.MAIL_GLOBAL_HOUR_CAP;
    delete process.env.MAIL_GLOBAL_DAY_CAP;
  });

  it('P2-2: 20 concurrent preview stores upsert, never 500, one row', async () => {
    const svc = bareCatalog();
    (svc as unknown as { ds: unknown }).ds = dsWith(realQuery);
    const view = svc as unknown as {
      storeImportPreviewRecord: (
        v: string,
        a: string,
        f: string,
      ) => Promise<void>;
    };
    const store = (v: string, a: string, f: string) =>
      view.storeImportPreviewRecord(v, a, f);
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        store('vendor-live', `actor-${i}`, 'fp-live'),
      ),
    );
    const rows = (await realQuery(
      `SELECT count(*)::int AS n FROM app_config
        WHERE key = 'product-import-preview:vendor-live:fp-live'`,
    )) as Array<{ n: number }>;
    expect(rows[0].n).toBe(1);
  });

  it('P2-4: extraProductIds jsonb refs counted on real PG', async () => {
    const pid = '11111111-1111-4111-8111-111111111111';
    await realQuery(
      `INSERT INTO bookings ("extraProductIds") VALUES ($1::jsonb)`,
      [JSON.stringify([pid])],
    );
    const svc = bareCatalog();
    (svc as unknown as { ds: unknown }).ds = dsWith(realQuery);
    const view = svc as unknown as {
      extraProductBookingRefs: (id: string) => Promise<number>;
    };
    const refs = (id: string) => view.extraProductBookingRefs(id);
    await expect(refs(pid)).resolves.toBe(1);
    await expect(refs('22222222-2222-4222-8222-222222222222')).resolves.toBe(0);
  });

  it('P2-1: 10 concurrent same-address reservations count distinct once', async () => {
    const svc = new MailerService(dsWith(realQuery) as never);
    const releases = await Promise.all(
      Array.from({ length: 10 }, () => reserve(svc, 'same@example.com')),
    );
    expect(await counter('distinct-count')).toBe(1);
    expect(await counter(':distinct:2')).toBe(10);
    expect(await counter('mail-rate:h:')).toBe(10);
    await Promise.all(releases.map((r) => r()));
    expect(await counter('distinct-count')).toBe(0);
    expect(await counter(':distinct:2')).toBe(0);
    expect(await counter('mail-rate:h:')).toBe(0);
    expect(await counter('mail-rate:d:')).toBe(0);
  });

  it('P2-1 narrow race: creator distinct bump fails after 2nd holder joined', async () => {
    // Hold the FIRST statement that would bump distinct-count,
    // let a second holder reserve the same address, then fail the
    // held statement (not applied). Distinct must still count the
    // surviving holder exactly once.
    let reached!: () => void;
    let releaseHold!: () => void;
    const reachedP = new Promise<void>((r) => (reached = r));
    const holdP = new Promise<void>((r) => (releaseHold = r));
    let armed = true;
    const query: Q = async (sql, params) => {
      const touchesDistinct = (params ?? []).some((p) =>
        String(p).includes('distinct-count'),
      );
      if (armed && touchesDistinct && sql.includes('INSERT')) {
        armed = false;
        reached();
        await holdP;
        throw new Error('synthetic distinct bump failure');
      }
      return realQuery(sql, params);
    };
    const svc = new MailerService(dsWith(query) as never);
    const first = reserve(svc, 'race@example.com').then(
      () => 'ok',
      () => 'rejected',
    );
    await reachedP;
    const release2 = await reserve(svc, 'race@example.com');
    releaseHold();
    await expect(first).resolves.toBe('rejected');
    expect(await counter('distinct-count')).toBe(1);
    expect(await counter(':distinct:2')).toBe(1);
    expect(await counter('mail-rate:h:')).toBe(1);
    expect(await counter('mail-rate:d:')).toBe(1);
    await release2();
    expect(await counter('distinct-count')).toBe(0);
    expect(await counter(':distinct:2')).toBe(0);
  });

  it('P2-1: day-bump DB failure rolls hour back, nothing leaks', async () => {
    const query: Q = async (sql, params) => {
      if (
        sql.includes('INSERT') &&
        (params ?? []).some((p) => String(p).startsWith('mail-rate:d:'))
      ) {
        throw new Error('synthetic day failure');
      }
      return realQuery(sql, params);
    };
    const svc = new MailerService(dsWith(query) as never);
    await expect(reserve(svc, 'a@example.com')).rejects.toThrow();
    expect(await counter('mail-rate:h:')).toBe(0);
    expect(await counter('mail-rate:d:')).toBeNull();
  });

  it('P2-1: cap exceeded mid-reservation rolls everything back', async () => {
    process.env.MAIL_GLOBAL_HOUR_CAP = '1000';
    process.env.MAIL_GLOBAL_DAY_CAP = '2';
    // Pre-seed distinct at cap: a new address must be refused and
    // its claim + hour/day bumps fully rolled back.
    const day = new Date().toISOString().slice(0, 10);
    await realQuery(
      `INSERT INTO app_config (key, value) VALUES ($1, '{"n":2}'::jsonb)`,
      [`mail-rate:distinct-count:${day}`],
    );
    const svc = new MailerService(dsWith(realQuery) as never);
    await expect(reserve(svc, 'new@example.com')).rejects.toThrow();
    expect(await counter('distinct-count')).toBe(2);
    expect(await counter(':distinct:2')).toBe(0);
    expect(await counter('mail-rate:h:')).toBe(0);
    expect(await counter('mail-rate:d:')).toBe(0);
  });

  it('P2-1 re-audit race: claim during last-holder release is never deleted', async () => {
    // Deterministic interleave: reserve A, then during A's release
    // reserve B for the same address at the exact point the old
    // code issued its separate DELETE (after UPDATE-to-0). Old:
    // B claims 0->1 (distinct bumped), the DELETE removes B's live
    // row, distinct dec hides it. Fixed: release is one atomic
    // statement (no separate DELETE to interleave into), so B
    // either joins before it or claims the zeroed row after it —
    // either way B's row and distinct=1 survive.
    let intercepted = false;
    let releaseB: (() => Promise<void>) | null = null;
    const svcB = new MailerService(dsWith(realQuery) as never);
    const query: Q = async (sql, params) => {
      if (!intercepted && sql.includes('DELETE FROM app_config')) {
        intercepted = true;
        releaseB = await reserve(svcB, 'release-race@example.com');
      }
      return realQuery(sql, params);
    };
    const svcA = new MailerService(dsWith(query) as never);
    const releaseA = await reserve(svcA, 'release-race@example.com');
    await releaseA();
    if (!releaseB) releaseB = await reserve(svcB, 'release-race@example.com');
    expect(await counter(':distinct:2')).toBe(1);
    expect(await counter('distinct-count')).toBe(1);
    await releaseB();
    expect(await counter(':distinct:2')).toBe(0);
    expect(await counter('distinct-count')).toBe(0);
    // Re-claim after full release counts distinct exactly once.
    const releaseC = await reserve(svcB, 'release-race@example.com');
    expect(await counter(':distinct:2')).toBe(1);
    expect(await counter('distinct-count')).toBe(1);
    await releaseC();
    expect(await counter('distinct-count')).toBe(0);
  });
});
