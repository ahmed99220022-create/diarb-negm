// D2 — boot leader gate: one replica per boot wave runs seed/RLS/
// heals/backfills. Fake lock client, no DB. Fail-open rules are the
// point: these steps are idempotent convergence, so a broken lock
// must restore the historical ungated boot, never skip heals forever.
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  acquireBootLeaderLock,
  bootLeaderGateEnabled,
  bootLockClientConfig,
  BOOT_LEADER_LOCK_NAME,
  type BootLockClientConfig,
} from './boot-leader';

function fakeClient(
  opts: {
    locked?: unknown;
    connectFail?: boolean;
    unlockOk?: boolean;
  } = {},
) {
  const queries: string[] = [];
  let ended = 0;
  const client = {
    queries,
    get ended() {
      return ended;
    },
    connect: () => {
      if (opts.connectFail) return Promise.reject(new Error('db down'));
      return Promise.resolve();
    },
    query: (sql: string) => {
      queries.push(sql);
      if (sql.includes('pg_try_advisory_lock')) {
        return Promise.resolve({ rows: [{ locked: opts.locked ?? true }] });
      }
      if (sql.includes('pg_advisory_unlock')) {
        return Promise.resolve({ rows: [{ unlocked: opts.unlockOk ?? true }] });
      }
      return Promise.resolve({ rows: [] });
    },
    end: () => {
      ended++;
      return Promise.resolve();
    },
  };
  return client;
}

describe('D2 boot leader gate', () => {
  beforeEach(() => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('gate env: only explicit off-ish values disable it', () => {
    expect(bootLeaderGateEnabled({})).toBe(true);
    expect(bootLeaderGateEnabled({ BOOT_LEADER_GATE: 'on' })).toBe(true);
    expect(bootLeaderGateEnabled({ BOOT_LEADER_GATE: 'typo' })).toBe(true);
    for (const v of ['off', 'OFF', 'false', '0', 'no']) {
      expect(bootLeaderGateEnabled({ BOOT_LEADER_GATE: v })).toBe(false);
    }
  });

  it('gate off: runs boot work, never touches the DB', async () => {
    let created = 0;
    const gate = await acquireBootLeaderLock({
      env: { BOOT_LEADER_GATE: 'off' },
      factory: () => {
        created++;
        return fakeClient();
      },
    });
    expect(gate).toMatchObject({ runBootWork: true, reason: 'gate-off' });
    expect(created).toBe(0);
    await gate.release();
  });

  it('leader: acquires the named lock, release unlocks once and ends', async () => {
    const client = fakeClient({ locked: true });
    const gate = await acquireBootLeaderLock({
      env: { DATABASE_URL: 'postgres://u:p@db.example.com:5432/app' },
      factory: () => client,
    });
    expect(gate).toMatchObject({ runBootWork: true, reason: 'acquired' });
    await gate.release();
    await gate.release(); // idempotent
    expect(
      client.queries.filter((q) => q.includes('pg_advisory_unlock')),
    ).toHaveLength(1);
    expect(client.ended).toBe(1);
    expect(BOOT_LEADER_LOCK_NAME).toBe('dn-boot:heals');
  });

  it('non-leader: lock held elsewhere skips boot work, closes client', async () => {
    const client = fakeClient({ locked: false });
    const gate = await acquireBootLeaderLock({
      env: { DATABASE_URL: 'postgres://u:p@db.example.com:5432/app' },
      factory: () => client,
    });
    expect(gate).toMatchObject({ runBootWork: false, reason: 'held-by-other' });
    expect(client.ended).toBe(1);
    expect(client.queries.some((q) => q.includes('pg_advisory_unlock'))).toBe(
      false,
    );
    await gate.release();
  });

  it('lock infra error fails OPEN to the historical ungated boot', async () => {
    const gate = await acquireBootLeaderLock({
      env: { DATABASE_URL: 'postgres://u:p@db.example.com:5432/app' },
      factory: () => fakeClient({ connectFail: true }),
    });
    expect(gate).toMatchObject({ runBootWork: true, reason: 'lock-error' });
  });

  it('malformed lock answer fails OPEN, never skips heals forever', async () => {
    const gate = await acquireBootLeaderLock({
      env: { DATABASE_URL: 'postgres://u:p@db.example.com:5432/app' },
      factory: () => fakeClient({ locked: 'yes' }),
    });
    expect(gate).toMatchObject({ runBootWork: true, reason: 'lock-error' });
  });

  it('transaction pooler without dedicated lock URL fails OPEN, no client', async () => {
    let created = 0;
    const gate = await acquireBootLeaderLock({
      env: {
        DB_POOL_MODE: 'transaction',
        DATABASE_URL: 'postgres://u:p@pooler.example.com:6543/app',
      },
      factory: () => {
        created++;
        return fakeClient();
      },
    });
    expect(gate).toMatchObject({
      runBootWork: true,
      reason: 'transaction-pooler-no-dedicated-lock',
    });
    expect(created).toBe(0);
  });

  it('dedicated lock URL wins and is used even in transaction mode', async () => {
    let seen: BootLockClientConfig | undefined;
    const gate = await acquireBootLeaderLock({
      env: {
        DB_POOL_MODE: 'transaction',
        DATABASE_URL: 'postgres://u:p@pooler.example.com:6543/app',
        SCHEDULER_LOCK_DATABASE_URL:
          'postgres://u:p@direct.example.com:5432/app',
      },
      factory: (config) => {
        seen = config;
        return fakeClient();
      },
    });
    expect(gate).toMatchObject({ runBootWork: true, reason: 'acquired' });
    expect(seen?.connectionString).toBe(
      'postgres://u:p@direct.example.com:5432/app',
    );
    await gate.release();
  });

  it('failed unlock terminates the lock session instead of pooling it', async () => {
    const client = fakeClient({ locked: true, unlockOk: false });
    const gate = await acquireBootLeaderLock({
      env: { DATABASE_URL: 'postgres://u:p@db.example.com:5432/app' },
      factory: () => client,
    });
    await gate.release();
    expect(client.queries.some((q) => q.includes('pg_terminate_backend'))).toBe(
      true,
    );
    expect(client.ended).toBe(1);
  });

  it('lock config: remote DATABASE_URL gets SSL, loopback/discrete do not', () => {
    expect(
      bootLockClientConfig({
        DATABASE_URL: 'postgres://u:p@db.example.com:5432/app',
      }).ssl,
    ).toEqual({ rejectUnauthorized: true });
    expect(
      bootLockClientConfig({
        DATABASE_URL: 'postgres://u:p@localhost:5432/app',
      }).ssl,
    ).toBeUndefined();
    expect(
      bootLockClientConfig({
        DATABASE_URL: 'postgres://u:p@db.example.com:5432/app?sslmode=disable',
      }).ssl,
    ).toBeUndefined();
    const discrete = bootLockClientConfig({ DB_HOST: 'db.internal' });
    expect(discrete).toMatchObject({ host: 'db.internal', port: 5432 });
    expect(discrete.connectionTimeoutMillis).toBe(5000);
  });
});

describe('D2 boot leader gate — main.ts wiring inventory', () => {
  const main = readFileSync(join(__dirname, 'main.ts'), 'utf8');

  it('every post-Nest boot block is leader-guarded (16 blocks)', () => {
    // RLS, owner password, departments, ads merge, categories,
    // revenue backfill, payment modes, fee matrix, subscriptions,
    // seed arrears, grace, roles, orphan subs, trial names, round8
    // catalog, trial wording, jobs, coupons, ad ledger, doctor
    // slots, doctor follow-up. A new boot heal must be guarded too
    // and this count updated consciously.
    // Count was stale on 0bd398d7 (16 actual, verified both sides);
    // reliability7 did not add/remove boot blocks.
    expect(main.match(/if \(runBootWork\)\s*try \{/g)).toHaveLength(16);
    expect(main).toContain(
      "if (runBootWork && opsBool(process.env, 'SEED', false))",
    );
    for (const step of [
      'seed(ds)',
      'enforceRlsOnAllTables(ds)',
      'applyOwnerPassword(ds)',
      'seedDefaultDepartments(ds)',
      'healMergedAdsActivity(ds',
      'healCategories(ds)',
      'backfillRevenueModels(ds)',
      'healVendorPaymentModes(ds)',
      'backfillDeliveryFeeMatrix(ds)',
      'ensureSubscriptionTerms()',
      'backfillSubscriptionPayments()',
      'resetSeedVendorArrears()',
      'healGraceUntilKuwaitMidnight()',
      'ensureVendorReceptionistRole()',
      'cleanupOrphanSubscriptions()',
      'cleanTrialUserNames()',
      'healRound8Catalog()',
      'cleanTrialWording()',
      'healJobsSeed()',
      'healCouponsSeed()',
      'healAdLedger()',
      'healDoctorSlotMinutes()',
      'healDoctorFollowUpDefaults()',
    ]) {
      expect(main).toContain(step);
    }
  });

  it('pre-ORM mutations are leader-or-synchronize-lock; receipt detector is not', () => {
    // Synchronize-off: leader-only as before. Synchronize-on: every
    // replica runs them, serialized by the synchronize lock held
    // across pre-ORM + NestFactory.create (synchronize-guard.ts).
    const gateAt = main.indexOf('if (runPreOrmWork) {');
    const dedupeAt = main.indexOf('await dedupeDuplicateEmails();');
    const convertAt = main.indexOf('await convertLegacyTimestamps();');
    const detectorAt = main.indexOf(
      'await assertNoDuplicateLiveReceipts(runPreOrmWork);',
    );
    expect(main).toContain(
      'const runPreOrmWork = runBootWork || syncLock !== null;',
    );
    expect(gateAt).toBeGreaterThan(-1);
    expect(dedupeAt).toBeGreaterThan(gateAt);
    expect(convertAt).toBeGreaterThan(gateAt);
    expect(detectorAt).toBeGreaterThan(convertAt);
  });

  it('lock released before listen; synchronize-on no longer bypasses', () => {
    expect(main.indexOf('await bootGate.release();')).toBeLessThan(
      main.indexOf('await app.listen(port)'),
    );
    expect(main).not.toContain("reason: 'synchronize-on'");
    expect(main).toContain('acquireBootLeaderLock()');
    // Lock order: synchronize lock first, then boot leader; the
    // synchronize lock is released after NestFactory.create and
    // before the leader heals/listen.
    const syncAt = main.indexOf('await acquireSynchronizeLock()');
    const leaderAt = main.indexOf('await acquireBootLeaderLock()');
    const nestAt = main.indexOf('NestFactory.create<NestExpressApplication>');
    const syncReleaseAt = main.indexOf('await syncLock.release();', nestAt);
    expect(syncAt).toBeGreaterThan(-1);
    expect(leaderAt).toBeGreaterThan(syncAt);
    expect(syncReleaseAt).toBeGreaterThan(
      main.indexOf('await bootGate.release();'),
    );
  });
});
