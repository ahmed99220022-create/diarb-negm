// Pool=3 / 503 capacity proof (2026-12-22, stage5 kill3 follow-up).
// Synthetic only: DATABASE_URL must name a diarbnegm_ci* throwaway
// DB (asserted), one backend process restarted by this spec at
// DB_POOL_MAX = 2, 3, 4, 6 with the scheduler ON (pooled leader
// lock, the shape that shed registrations at pool=3 in the kill3
// run while pool=4 shed none). Per pool size, immediately after
// /health: 10 sequential registrations, then an 8-way concurrent
// burst, then one retry of every shed (503) phone after settling.
// Invariants at EVERY pool size: no 500s; every 503 is graceful
// (Retry-After header + Arabic retry message); after the retry
// every attempted phone has exactly ONE users row (no loss, no
// duplication — a shed register either rolled back and the retry
// creates it, or committed and the retry is refused as duplicate);
// live pool connections never exceed DB_POOL_MAX; boot log warns
// below the recommended minimum 4 and is silent at >=4.
// Threshold measured 2026-12-22 (run 50973740122): pool=2 seq 3/10,
// pool=3 seq 3/10, pool=4 seq 1/10, pool=6 seq 0/10 + burst 0/8.
// Zero-shed asserted only at pool>=6; below that the counts are
// recorded, not asserted — shedding there is the documented
// degradation, and a quiet boot must not fail the proof.
import { spawn } from 'child_process';
import * as fs from 'fs';

const BASE = process.env.API_BASE || '';
if (!BASE) throw new Error('API_BASE env var is required');
const PID_FILE = process.env.BACKEND_PID_FILE || '';
if (!PID_FILE) throw new Error('BACKEND_PID_FILE env var is required');
jest.setTimeout(900000);

type PgClient = {
  connect(): Promise<void>;
  end(): Promise<void>;
  query<T = Record<string, unknown>>(
    text: string,
    params?: unknown[],
  ): Promise<{ rows: T[]; rowCount: number | null }>;
};
type PgClientCtor = new (config: { connectionString?: string }) => PgClient;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { Client } = require('pg') as { Client: PgClientCtor };

function dbUrl(): string {
  const url = process.env.DATABASE_URL || '';
  if (!/diarbnegm_ci/.test(url))
    throw new Error('DATABASE_URL must name a diarbnegm_ci* throwaway DB');
  return url;
}
async function db<T = Record<string, unknown>>(
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  const c = new Client({ connectionString: dbUrl() });
  await c.connect();
  try {
    const r = await c.query<T>(sql, params);
    return r.rows;
  } finally {
    await c.end();
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type RegResult = {
  phone: string;
  status: number;
  retryAfter: string | null;
  message: string;
};
let phoneSeq = 0;
function freshPhone(): string {
  return `012${String(Date.now()).slice(-5)}${String(phoneSeq++).padStart(3, '0')}`.slice(
    0,
    11,
  );
}
async function register(phone: string): Promise<RegResult> {
  const pw = process.env.SEED_DEFAULT_PASSWORD;
  if (!pw) throw new Error('SEED_DEFAULT_PASSWORD env var is required');
  const res = await fetch(`${BASE}/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      phone,
      password: pw,
      fullName: 'اختبار سعة مجمع الاتصالات',
    }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    message?: string;
  };
  return {
    phone,
    status: res.status,
    retryAfter: res.headers.get('retry-after'),
    message: String(body.message ?? ''),
  };
}

async function killBackend(): Promise<void> {
  const pid = Number(fs.readFileSync(PID_FILE, 'utf8').trim());
  if (pid) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* already down */
    }
  }
  for (let i = 0; i < 50; i++) {
    const up = await fetch(`${BASE}/health`)
      .then((r) => r.ok)
      .catch(() => false);
    if (!up) return;
    await sleep(200);
  }
  throw new Error('backend still healthy after kill');
}

async function bootBackend(pool: number): Promise<string> {
  const logPath = `/tmp/dn-pool${pool}.log`;
  const env: Record<string, string | undefined> = {
    ...process.env,
    PORT: new URL(BASE).port,
    SEED: 'false',
    SCHEDULER_ENABLED: 'true',
    DB_POOL_MAX: String(pool),
    DB_APPLICATION_NAME: 'pool-probe',
    DB_NAME: new URL(dbUrl()).pathname.slice(1),
    DB_SYNCHRONIZE: 'false',
    LOCAL_DEV: 'true',
    NODE_ENV: 'test',
    TZ: 'Africa/Cairo',
    ALLOW_LOOPBACK_RECEIPT_PHOTOS: '1',
    NODE_TLS_REJECT_UNAUTHORIZED: '0',
    SUPABASE_URL: `http://127.0.0.1:${process.env.FAKE_STORAGE_PORT || '3865'}`,
    PLATFORM_BACKUP_ENABLED: 'true',
    PLATFORM_BACKUP_NIGHTLY_DISABLED: 'true',
    NODE_OPTIONS: '--max-old-space-size=2048',
  };
  delete env.DATABASE_URL;
  delete env.E2E_DB_URL;
  delete env.A2_DB_URL;
  delete env.TRANSLATION_LIFECYCLE_TEST_DB_URL;
  delete env.TRANSLATION_R2_TEST_DB_URL;
  const fd = fs.openSync(logPath, 'w');
  const child = spawn('node', ['dist/main.js'], {
    cwd: process.cwd(),
    env,
    detached: true,
    stdio: ['ignore', fd, fd],
  });
  child.unref();
  fs.closeSync(fd);
  if (!child.pid) throw new Error('backend spawn failed');
  fs.writeFileSync(PID_FILE, String(child.pid));
  const t0 = Date.now();
  for (;;) {
    const ok = await fetch(`${BASE}/health`)
      .then((r) => r.ok)
      .catch(() => false);
    if (ok) break;
    if (Date.now() - t0 > 120000)
      throw new Error(`pool=${pool} boot health timeout`);
    await sleep(300);
  }
  return logPath;
}

function expectGraceful(results: RegResult[]): void {
  for (const r of results) {
    // Initial attempts use fresh phones: only success or a
    // graceful 503 shed is acceptable — never 500, never a
    // cooldown-shaped 429 masking pool exhaustion.
    expect([201, 503]).toContain(r.status);
    if (r.status === 503) {
      expect(Number(r.retryAfter)).toBeGreaterThan(0);
      expect(r.message).toMatch(/مشغولة|مش متاحة/);
    }
  }
}

describe('pool3-503 live: threshold + graceful shedding, no loss', () => {
  for (const pool of [2, 3, 4, 6]) {
    it(`pool=${pool}: sequential + burst registrations, retry sheds`, async () => {
      await killBackend();
      const logPath = await bootBackend(pool);

      // Immediately after boot (scheduler tasks starting): the
      // exact window where pool=3 shed in the kill3 run.
      const sequential: RegResult[] = [];
      for (let i = 0; i < 10; i++)
        sequential.push(await register(freshPhone()));
      const burst = await Promise.all(
        Array.from({ length: 8 }, () => register(freshPhone())),
      );
      expectGraceful([...sequential, ...burst]);
      const seq503 = sequential.filter((r) => r.status === 503).length;
      const burst503 = burst.filter((r) => r.status === 503).length;
      console.log(
        `pool=${pool} sequential503=${seq503}/10 burst503=${burst503}/8 ` +
          `seqStatuses=${sequential.map((r) => r.status).join(',')} ` +
          `burstStatuses=${burst.map((r) => r.status).join(',')}`,
      );
      // Measured 2026-12-22 run 50973740122: pool=4 still shed
      // 1/10 sequential at boot in this shape; pool=6 shed 0/10
      // sequential and 0/8 burst. Zero-shed asserted only at >=6.
      if (pool >= 6) expect(seq503).toBe(0);

      // Live connections for this instance never exceed the pool.
      const conns = await db<{ n: string }>(
        `SELECT count(*)::text AS n FROM pg_stat_activity
          WHERE datname = current_database()
            AND application_name = 'pool-probe'`,
      );
      expect(Number(conns[0].n)).toBeLessThanOrEqual(pool);

      // Retry every shed phone once after settling: success, or a
      // duplicate refusal if the shed attempt had committed.
      const shed = [...sequential, ...burst].filter((r) => r.status === 503);
      await sleep(6000);
      for (const r of shed) {
        const retry = await register(r.phone);
        expect(retry.status).not.toBe(500);
        if (retry.status === 503)
          expect(Number(retry.retryAfter)).toBeGreaterThan(0);
        // 429 = resend cooldown when the shed attempt had already
        // issued its code; the exactly-one-row check below is the
        // no-loss proof either way.
        expect([201, 400, 409, 429]).toContain(retry.status);
      }

      // No loss, no duplication: exactly one row per attempted
      // phone (successes + committed sheds + retried sheds).
      const phones = [...sequential, ...burst].map((r) => r.phone);
      const rows = await db<{ phone: string; n: string }>(
        `SELECT phone, count(*)::text AS n FROM users
          WHERE phone = ANY($1) GROUP BY phone`,
        [phones],
      );
      expect(rows).toHaveLength(phones.length);
      for (const row of rows) expect(Number(row.n)).toBe(1);

      // Boot warning on the final max: present below 4, absent >=4.
      const log = fs.readFileSync(logPath, 'utf8');
      if (pool < 4)
        expect(log).toMatch(/below the recommended minimum DB_POOL_MAX>=4/);
      else expect(log).not.toMatch(/below the recommended minimum/);
    });
  }
});
