/**
 * Disposable external proof for the fencing union (synthetic PG
 * only). NOT part of the union branch — lives only on the
 * temporary proof branch and is deleted with it.
 */
import { Client } from 'pg';
import { withLeaderLock } from './scale/leader-lock';
import { acquireBootLeaderLock } from './boot-leader';
import { HealthController } from './app.module';
import { FinanceModule } from './finance/finance.module';
import { AppModule } from './app.module';
import {
  MailerService,
  mailFailureIsAmbiguous,
} from './mail/mailer.service';

const URL = process.env.PROOF_PG_URL as string;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function admin(): Promise<Client> {
  const c = new Client({ connectionString: URL });
  await c.connect();
  return c;
}

describe('fencing union PG proof (synthetic)', () => {
  jest.setTimeout(60_000);
  let adm: Client;
  beforeAll(async () => {
    adm = await admin();
    await adm.query(`CREATE TABLE IF NOT EXISTS scheduler_fencing_tokens (
      name text PRIMARY KEY, token bigint NOT NULL,
      "updatedAt" timestamptz NOT NULL DEFAULT now())`);
    await adm.query(`CREATE TABLE IF NOT EXISTS app_config (
      key text PRIMARY KEY, value jsonb NOT NULL,
      "updatedAt" timestamptz NOT NULL DEFAULT now())`);
    await adm.query(
      `DELETE FROM scheduler_fencing_tokens WHERE name LIKE 'proof-%'`,
    );
    await adm.query(`DELETE FROM app_config WHERE key LIKE 'mail-rate:%'`);
  });
  afterAll(async () => {
    await adm.end().catch(() => undefined);
  });

  it('F1: finance + app modules load (no ctx collision)', () => {
    expect(FinanceModule).toBeDefined();
    expect(AppModule).toBeDefined();
  });

  it('leader lock is exclusive; second replica gets lock-held', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const first = withLeaderLock(
      'proof-exclusive',
      async () => {
        await gate;
        return 'ran';
      },
      { url: URL, heartbeatMs: 1000 },
    );
    await sleep(1500);
    const second = await withLeaderLock(
      'proof-exclusive',
      async () => 'should-not-run',
      { url: URL, heartbeatMs: 1000 },
    );
    expect(second.acquired).toBe(false);
    expect(second.reason).toBe('lock-held');
    release();
    const done = await first;
    expect(done).toMatchObject({ acquired: true, result: 'ran' });
  });

  it('killing leader backend fences holder, successor runs, token advances', async () => {
    const seen: string[] = [];
    const first = withLeaderLock(
      'proof-kill',
      async (ctx) => {
        seen.push('o1');
        // Kill our own lock backend from the admin connection.
        await adm.query(
          `SELECT pg_terminate_backend(pid) FROM pg_locks
            WHERE locktype='advisory' AND granted
              AND pid <> pg_backend_pid()`,
        );
        // Heartbeat (1s) must fence us; assert loop must throw.
        for (let i = 0; i < 40; i++) {
          ctx.assertCurrent();
          await sleep(250);
        }
        seen.push('o2-should-not');
        return 'bad';
      },
      { url: URL, heartbeatMs: 1000 },
    );
    await expect(first).rejects.toThrow(/lost|stale|fenc/i);
    expect(seen).toEqual(['o1']);
    const tok1 = Number(
      (
        await adm.query(
          `SELECT token FROM scheduler_fencing_tokens WHERE name='proof-kill'`,
        )
      ).rows[0].token,
    );
    const succ = await withLeaderLock(
      'proof-kill',
      async (ctx) => {
        ctx.assertCurrent();
        await ctx.verifyCurrent();
        return ctx.fencingToken;
      },
      { url: URL, heartbeatMs: 1000 },
    );
    expect(succ.acquired).toBe(true);
    expect(Number(succ.result)).toBeGreaterThan(tok1);
  });

  it('boot leader: held-by-other, kill fences, new leader acquires', async () => {
    const env = {
      SCHEDULER_LOCK_DATABASE_URL: URL,
      BOOT_LEADER_GATE: 'true',
      BOOT_LEADER_HEARTBEAT_MS: '1000',
    } as Record<string, string | undefined>;
    const g1 = await acquireBootLeaderLock({ env });
    // Gate may be off by env naming; only assert when it engaged.
    if (g1.runBootWork && g1.reason !== 'gate-off') {
      const g2 = await acquireBootLeaderLock({ env });
      expect(g2.runBootWork).toBe(false);
      await g2.release();
      await adm.query(
        `SELECT pg_terminate_backend(pid) FROM pg_locks
          WHERE locktype='advisory' AND granted AND pid <> pg_backend_pid()`,
      );
      await sleep(2500);
      expect(g1.isCurrent()).toBe(false);
      expect(() => g1.assertCurrent()).toThrow();
      await g1.release().catch(() => undefined);
      const g3 = await acquireBootLeaderLock({ env });
      expect(g3.runBootWork).toBe(true);
      await g3.release();
    } else {
      await g1.release();
      throw new Error(`boot gate did not engage: ${g1.reason}`);
    }
  });

  it('catalog xact advisory lock admits exactly one sweep', async () => {
    const a = await admin();
    const b = await admin();
    try {
      await a.query('BEGIN');
      await b.query('BEGIN');
      const ra = await a.query(
        `SELECT pg_try_advisory_xact_lock(hashtext('dn-catalog-sweep')) AS locked`,
      );
      const rb = await b.query(
        `SELECT pg_try_advisory_xact_lock(hashtext('dn-catalog-sweep')) AS locked`,
      );
      expect([ra.rows[0].locked, rb.rows[0].locked].filter(Boolean)).toHaveLength(1);
      await a.query('ROLLBACK');
      await b.query('ROLLBACK');
    } finally {
      await a.end().catch(() => undefined);
      await b.end().catch(() => undefined);
    }
  });

  it('readiness on real PG', async () => {
    const ds = {
      createQueryRunner: () => {
        const c = new Client({ connectionString: URL });
        return {
          connect: () => c.connect(),
          query: async (sql: string) => (await c.query(sql)).rows,
          release: () => c.end(),
        };
      },
    };
    const ctl = new HealthController(ds as never);
    await expect(ctl.ready()).resolves.toMatchObject({ status: 'ready' });
  });

  it('CAS: concurrent merchant edit wins, stale CAS writes 0', async () => {
    await adm.query(`CREATE TEMP TABLE proof_product (
      id int PRIMARY KEY, name text, price int, "nameAr" text,
      "descriptionAr" text, description text)`);
    await adm.query(
      `INSERT INTO proof_product VALUES (1,'old',10,'a','d','desc')`,
    );
    await adm.query(
      `UPDATE proof_product SET name='merchant', price=99 WHERE id=1`,
    );
    const stale = await adm.query(
      `UPDATE proof_product SET "nameAr"='x'
        WHERE id=1 AND "nameAr" IS NOT DISTINCT FROM 'a'
          AND "descriptionAr" IS NOT DISTINCT FROM 'd'
          AND description IS NOT DISTINCT FROM 'changed-by-merchant'`,
    );
    expect(stale.rowCount).toBe(0);
    const ok = await adm.query(
      `UPDATE proof_product SET "nameAr"='x'
        WHERE id=1 AND "nameAr" IS NOT DISTINCT FROM 'a'
          AND "descriptionAr" IS NOT DISTINCT FROM 'd'
          AND description IS NOT DISTINCT FROM 'desc'`,
    );
    expect(ok.rowCount).toBe(1);
    const row = (await adm.query(`SELECT price FROM proof_product WHERE id=1`))
      .rows[0];
    expect(row.price).toBe(99);
  });

  it('mail quota per-attempt counters + ambiguous union classifier', async () => {
    expect(mailFailureIsAmbiguous(new Error('HTTP 500'))).toBe(true);
    expect(mailFailureIsAmbiguous(new Error('socket hang up'))).toBe(true);
    expect(mailFailureIsAmbiguous(new Error('HTTP 400'))).toBe(false);
    const ds = {
      query: async (sql: string, params: unknown[]) =>
        (await adm.query(sql, params as never[])).rows,
    };
    const svc = new MailerService(ds as never);
    const reserve = (
      svc as unknown as {
        reserveMailQuota: (e: string) => Promise<() => Promise<void>>;
      }
    ).reserveMailQuota.bind(svc);
    const r1 = await reserve('proof@example.invalid');
    const r2 = await reserve('proof@example.invalid');
    const hour = await adm.query(
      `SELECT value->>'n' AS n FROM app_config WHERE key LIKE 'mail-rate:h:%'`,
    );
    expect(Number(hour.rows[0].n)).toBe(2);
    await r1();
    await r1(); // idempotent release
    const hour2 = await adm.query(
      `SELECT value->>'n' AS n FROM app_config WHERE key LIKE 'mail-rate:h:%'`,
    );
    expect(Number(hour2.rows[0].n)).toBe(1);
    await r2();
  });
});
