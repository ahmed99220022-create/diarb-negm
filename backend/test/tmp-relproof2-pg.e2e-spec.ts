// Disposable synthetic PG proof (2026-12-22, stage6 reliability
// fix2 head vs baseline bfc02270). Embedded Postgres only, fake
// credentials, no real mail (fetch mocked), no alerts (OFF),
// Redis OFF / NOT RUN. Deleted with the temporary branch.
// Loose `any` at boundaries so the same probe compiles on the
// baseline (where bumpFencingToken has no timeout parameter).
import * as fs from 'fs';
import { MailerService } from '../src/mail/mailer.service';
import { SubscriptionSchedulerService } from '../src/people/subscription-scheduler.service';
import {
  bumpFencingToken,
  insertDedupedNotification,
} from '../src/reliability';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const EmbeddedPostgres = require('embedded-postgres').default;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { Client } = require('pg');

const PORT = 55439;
const DB = 'relproof2_synthetic';
const DATA_DIR = `/tmp/relproof2-pg-data-${process.pid}`;
const CONN = {
  host: '127.0.0.1',
  port: PORT,
  user: 'relproof2',
  password: 'relproof2-synthetic-only',
  database: DB,
};

type PgClient = {
  connect(): Promise<void>;
  query(sql: string, params?: unknown[]): Promise<{ rows: any[] }>;
  end(): Promise<void>;
  on(ev: string, fn: (e: Error) => void): void;
};
const newClient = (): PgClient => {
  const c = new Client(CONN) as PgClient;
  c.on('error', () => undefined);
  return c;
};
const q =
  (c: PgClient) =>
  (sql: string, params?: unknown[]): Promise<{ rows: any[] }> =>
    c.query(sql, params);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let pg: any;
let admin: PgClient;
const OLD_FETCH = globalThis.fetch;
const ENV_KEYS = [
  'GMAIL_CLIENT_ID',
  'GMAIL_CLIENT_SECRET',
  'GMAIL_REFRESH_TOKEN',
  'MAIL_HOST',
  'MAIL_GLOBAL_HOUR_CAP',
  'MAIL_GLOBAL_DAY_CAP',
  'SCHEDULER_LOCK',
  'SCHEDULER_LOCK_DATABASE_URL',
  'SHUTDOWN_DRAIN_TIMEOUT_MS',
  'NODE_ENV',
] as const;
const savedEnv: Record<string, string | undefined> = {};

beforeAll(async () => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  pg = new EmbeddedPostgres({
    databaseDir: DATA_DIR,
    user: CONN.user,
    password: CONN.password,
    port: PORT,
    persistent: false,
  });
  await pg.initialise();
  await pg.start();
  await pg.createDatabase(DB);
  admin = newClient();
  await admin.connect();
  await admin.query(`
    CREATE TABLE scheduler_fencing_tokens (
      name text PRIMARY KEY, token bigint NOT NULL,
      "updatedAt" timestamptz NOT NULL DEFAULT now());
    CREATE TABLE notifications (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "userId" uuid NOT NULL, type text NOT NULL,
      "titleAr" text NOT NULL, "bodyAr" text NOT NULL,
      data jsonb, "createdAt" timestamptz NOT NULL DEFAULT now());
    CREATE UNIQUE INDEX "UQ_notifications_dedupe_window"
      ON notifications
        ("userId", type, (data->>'dedupeKey'), (data->>'dedupeWindow'))
      WHERE data->>'dedupeKey' IS NOT NULL
        AND data->>'dedupeWindow' IS NOT NULL;
    CREATE TABLE app_config (
      key text PRIMARY KEY, value jsonb NOT NULL,
      description text, "updatedAt" timestamptz NOT NULL DEFAULT now());
    CREATE TABLE relproof_task_log (name text PRIMARY KEY, at timestamptz NOT NULL DEFAULT now());
    CREATE SCHEMA relproof_empty;
    INSERT INTO scheduler_fencing_tokens (name, token) VALUES ('relproof-fence', 41);
  `);
}, 120_000);

afterAll(async () => {
  globalThis.fetch = OLD_FETCH;
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  await admin?.end().catch(() => undefined);
  await pg?.stop().catch(() => undefined);
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  jest.restoreAllMocks();
}, 60_000);

describe('PG live: fencing bump (real row lock)', () => {
  it('bump blocked by a real FOR SHARE row lock times out fail-closed; token unchanged; succeeds after release', async () => {
    const a = newClient();
    const b = newClient();
    await a.connect();
    await b.connect();
    try {
      await a.query('BEGIN');
      await a.query(
        `SELECT token FROM scheduler_fencing_tokens WHERE name='relproof-fence' FOR SHARE`,
      );
      const bPid = Number(
        (await b.query('SELECT pg_backend_pid() AS pid')).rows[0].pid,
      );
      // Baseline safety net: release the lock after 3.5s so a
      // timeout-less bump resolves late instead of hanging the job.
      const releaser = sleep(3500).then(() =>
        a.query('ROLLBACK').catch(() => undefined),
      );
      const t0 = Date.now();
      let outcome = 'pending';
      const bump = (bumpFencingToken as any)(q(b), 'relproof-fence', 800)
        .then((v: unknown) => {
          outcome = `resolved:${String(v)}`;
        })
        .catch((e: Error) => {
          outcome = `rejected:${e.message}`;
        });
      await Promise.race([bump, sleep(2600)]);
      const elapsed = Date.now() - t0;
      // Caller must fail closed fast, not wait for the lock.
      expect(outcome).toMatch(/^rejected:.*timed out/);
      expect(elapsed).toBeLessThan(2600);
      const tok = Number(
        (
          await admin.query(
            `SELECT token FROM scheduler_fencing_tokens WHERE name='relproof-fence'`,
          )
        ).rows[0].token,
      );
      expect(tok).toBe(41);
      // Tear down the abandoned queued bump on b, release a, then a
      // fresh bump lands exactly +1.
      await admin.query('SELECT pg_terminate_backend($1)', [bPid]);
      await releaser;
      await sleep(300);
      const c = newClient();
      await c.connect();
      try {
        await expect(
          (bumpFencingToken as any)(q(c), 'relproof-fence', 5000),
        ).resolves.toBe(42);
      } finally {
        await c.end().catch(() => undefined);
      }
    } finally {
      await a.query('ROLLBACK').catch(() => undefined);
      await a.end().catch(() => undefined);
      await b.end().catch(() => undefined);
    }
  }, 30_000);

  it('non-42P01 bump error fails closed (read-only tx), 42P01 stays tokenless', async () => {
    const c = newClient();
    await c.connect();
    try {
      await c.query('BEGIN READ ONLY');
      await expect(
        (bumpFencingToken as any)(q(c), 'relproof-fence', 5000),
      ).rejects.toThrow();
      await c.query('ROLLBACK');
      await c.query('SET search_path TO relproof_empty');
      await expect(
        (bumpFencingToken as any)(q(c), 'relproof-fence', 5000),
      ).resolves.toBeNull();
      await c.query('RESET search_path');
    } finally {
      await c.end().catch(() => undefined);
    }
  }, 30_000);
});

describe('PG live: notification outbox dedupe across two connections', () => {
  it('10 concurrent deduped inserts over 2 connections insert exactly one row', async () => {
    const c1 = newClient();
    const c2 = newClient();
    await c1.connect();
    await c2.connect();
    try {
      const userId = '11111111-1111-4111-8111-111111111111';
      const results = await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          insertDedupedNotification(q(i % 2 ? c1 : c2), {
            userId,
            type: 'relproof_alert',
            titleAr: 'تنبيه تجريبي',
            bodyAr: 'synthetic',
            dedupeKey: 'relproof-key-1',
          }),
        ),
      );
      expect(results.filter(Boolean)).toHaveLength(1);
      const n = Number(
        (
          await admin.query(
            `SELECT count(*)::int AS n FROM notifications WHERE type='relproof_alert'`,
          )
        ).rows[0].n,
      );
      expect(n).toBe(1);
      // A different key still inserts (dedupe is keyed, not a mute).
      await expect(
        insertDedupedNotification(q(c1), {
          userId,
          type: 'relproof_alert',
          titleAr: 'تنبيه تجريبي',
          bodyAr: 'synthetic',
          dedupeKey: 'relproof-key-2',
        }),
      ).resolves.toBe(true);
    } finally {
      await c1.end().catch(() => undefined);
      await c2.end().catch(() => undefined);
    }
  }, 30_000);
});

describe('PG live: durable mail quota under concurrency (2 instances)', () => {
  it('cap 5 across two MailerService instances / two PG connections: exactly 5 of 12 sends land', async () => {
    process.env.GMAIL_CLIENT_ID = 'synthetic-client';
    process.env.GMAIL_CLIENT_SECRET = 'synthetic-secret';
    process.env.GMAIL_REFRESH_TOKEN = 'synthetic-refresh';
    delete process.env.MAIL_HOST;
    process.env.MAIL_GLOBAL_HOUR_CAP = '5';
    process.env.MAIL_GLOBAL_DAY_CAP = '5';
    let sendCalls = 0;
    globalThis.fetch = jest.fn(async (url: string) => {
      if (String(url).includes('oauth2.googleapis.com')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ access_token: 'synthetic', expires_in: 3600 }),
        } as Response;
      }
      sendCalls += 1;
      await sleep(50);
      return {
        ok: true,
        status: 200,
        json: async () => ({}),
      } as Response;
    }) as any;
    const mkDs = () => {
      const c = newClient();
      const ready = c.connect();
      return {
        client: c,
        ds: {
          query: async (sql: string, params: unknown[]) => {
            await ready;
            return (await c.query(sql, params)).rows;
          },
        },
      };
    };
    const d1 = mkDs();
    const d2 = mkDs();
    const m1 = new MailerService(d1.ds as never);
    const m2 = new MailerService(d2.ds as never);
    try {
      const sends = Array.from({ length: 12 }, (_, i) =>
        (i % 2 ? m1 : m2).sendNoticeEmail(
          `user${i}@example.com`,
          's',
          'body',
          `U${i}`,
        ),
      );
      const settled = await Promise.allSettled(sends);
      const ok = settled.filter((s) => s.status === 'fulfilled').length;
      const refused = settled.filter((s) => s.status === 'rejected').length;
      expect(ok).toBe(5);
      expect(refused).toBe(7);
      expect(sendCalls).toBe(5);
      const counters = await admin.query(
        `SELECT key, (value->>'n')::int AS n FROM app_config
          WHERE key LIKE 'mail-rate:h:%' OR key LIKE 'mail-rate:distinct-count:%'
          ORDER BY key`,
      );
      expect(counters.rows.map((r: any) => r.n)).toEqual([5, 5]);
    } finally {
      await d1.client.end().catch(() => undefined);
      await d2.client.end().catch(() => undefined);
    }
  }, 30_000);
});

describe('PG live: shutdown during a running scheduler task', () => {
  const fakeDs = () => ({
    query: async (sql: string, params?: unknown[]) =>
      (await admin.query(sql, params)).rows,
    createQueryRunner: () => {
      const c = newClient();
      return {
        connect: () => c.connect(),
        query: async (sql: string, params?: unknown[]) =>
          (await c.query(sql, params)).rows,
        release: () => c.end().catch(() => undefined),
      };
    },
  });

  it('onModuleDestroy waits for the in-flight locked task, its PG write lands, lock is free after', async () => {
    process.env.NODE_ENV = 'test';
    delete process.env.SCHEDULER_LOCK;
    delete process.env.SCHEDULER_LOCK_DATABASE_URL;
    process.env.SHUTDOWN_DRAIN_TIMEOUT_MS = '10000';
    const svc = new SubscriptionSchedulerService(
      null as never,
      fakeDs() as never,
    );
    let started!: () => void;
    const startedP = new Promise<void>((r) => (started = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    (svc as any).startIntervalTask(
      'relproof-shutdown-task',
      async () => {
        started();
        await gate;
        await admin.query(
          `INSERT INTO relproof_task_log (name) VALUES ('shutdown-waited')
           ON CONFLICT (name) DO NOTHING`,
        );
      },
      600_000,
      true,
      60_000,
    );
    await startedP;
    const t0 = Date.now();
    const destroying = svc.onModuleDestroy();
    await sleep(800);
    release();
    await destroying;
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeGreaterThanOrEqual(700);
    const row = await admin.query(
      `SELECT name FROM relproof_task_log WHERE name='shutdown-waited'`,
    );
    expect(row.rows).toHaveLength(1);
    const free = await admin.query(
      `SELECT pg_try_advisory_lock(hashtext($1)) AS locked`,
      ['dn-sched:relproof-shutdown-task'],
    );
    expect(free.rows[0].locked).toBe(true);
    await admin.query(`SELECT pg_advisory_unlock(hashtext($1))`, [
      'dn-sched:relproof-shutdown-task',
    ]);
    svc.stop();
  }, 30_000);

  it('drain is bounded: destroy returns within budget even if the task never finishes', async () => {
    process.env.NODE_ENV = 'test';
    delete process.env.SCHEDULER_LOCK;
    delete process.env.SCHEDULER_LOCK_DATABASE_URL;
    process.env.SHUTDOWN_DRAIN_TIMEOUT_MS = '1000';
    // Head shares one drain clock process-wide; reset if present so
    // this scenario measures its own budget (baseline has no clock).
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const rel = require('../src/reliability');
      rel.resetDrainClockForTest?.();
    } catch {
      /* baseline */
    }
    const svc = new SubscriptionSchedulerService(
      null as never,
      fakeDs() as never,
    );
    let started!: () => void;
    const startedP = new Promise<void>((r) => (started = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    (svc as any).startIntervalTask(
      'relproof-shutdown-bounded',
      async () => {
        started();
        await gate;
      },
      600_000,
      true,
      60_000,
    );
    await startedP;
    const t0 = Date.now();
    await svc.onModuleDestroy();
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeLessThan(4000);
    release();
    await sleep(500);
    svc.stop();
  }, 30_000);
});
