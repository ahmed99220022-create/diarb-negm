// D1 pool budget (candidate c6778a1): default DB_POOL_MAX=10/replica
// vs the Supabase session-pooler ceiling of 15, a budget check that
// was silent unless DB_POOL_CEILING+DB_REPLICAS were both hand-set,
// boot/scheduler connections outside the budget math, and intIn
// silently rewriting 0/invalid/clamped values. All local/synthetic:
// env objects only, no DB, no network. Fake URLs use a non-routable
// example host under the real pooler suffix so inference is tested
// without touching (or naming) any real project.
import {
  resolveDbPoolConfig,
  resolveScaleConfig,
  resolveSchedulerLockSlots,
} from './scale/scale-config';

const SUPA_SESSION =
  'postgres://user:pass@aws-0-eu-central-1.pooler.supabase.com:5432/postgres';
const SUPA_TX =
  'postgres://user:pass@aws-0-eu-central-1.pooler.supabase.com:6543/postgres';

describe('D1 pool budget', () => {
  it('single replica on Supabase session pooler: candidate defaults, ceiling inferred, headroom counts boot reserve', () => {
    const pool = resolveDbPoolConfig({ DATABASE_URL: SUPA_SESSION });
    expect(pool.max).toBe(10);
    expect(pool.extra.max).toBe(10);
    expect(pool.warnings).toEqual([]);
    expect(pool.budget).toMatchObject({
      replicas: 1,
      replicasAssumed: true,
      ceiling: 15,
      ceilingSource: 'supabase-session-pooler',
      bootReserve: 1,
      schedulerLockReserve: 3, // capacity P1-1 bound (min 3), inside the pool
      total: 12, // + raw-client reserve 1 (reliability7 P2-7)
      headroom: 3,
    });
  });

  it('2nd replica: default max auto-sizes to fit 15 instead of 2x10=20 refused connections', () => {
    const pool = resolveDbPoolConfig({
      DATABASE_URL: SUPA_SESSION,
      DB_REPLICAS: '2',
    });
    // Reliability7 P2-7 per-replica reserves: boot 2 + raw 2 = 4;
    // floor((15 - 4) / 2) = 5; 2*5+4 = 14.
    expect(pool.max).toBe(5);
    expect(pool.extra.max).toBe(5);
    expect(pool.budget.total).toBe(14);
    expect(pool.budget.headroom).toBe(1);
    expect(pool.warnings.join(' ')).toMatch(
      /pool budget:.*auto-sizing DB_POOL_MAX to 5/,
    );
    expect(pool.warnings.join(' ')).not.toMatch(/exceeded/);
  });

  it('dedicated scheduler-lock client is reserved outside the pool', () => {
    const pool = resolveDbPoolConfig({
      DATABASE_URL: SUPA_SESSION,
      DB_REPLICAS: '2',
      SCHEDULER_LOCK_DATABASE_URL:
        'postgres://user:pass@db.example.invalid:5432/postgres',
    });
    // Per-replica: boot 2 + raw 2 + lock 2x3 = 10;
    // floor((15 - 10) / 2) = 2; 2*2+10 = 14.
    expect(pool.max).toBe(2);
    expect(pool.budget).toMatchObject({
      schedulerLockReserve: 3,
      total: 14,
      headroom: 1,
    });
  });

  it('explicit DB_POOL_MAX is operator intent: kept, but exceeded is loud (incl. reserves)', () => {
    const pool = resolveDbPoolConfig({
      DATABASE_URL: SUPA_SESSION,
      DB_REPLICAS: '2',
      DB_POOL_MAX: '10',
    });
    expect(pool.max).toBe(10);
    expect(pool.budget.total).toBe(24); // 2*10 + boot 2 + raw 2
    expect(pool.warnings.join(' ')).toMatch(
      /pool budget exceeded:.*= 24 > ceiling\(15/,
    );
  });

  it('explicit ceiling works without Supabase inference; staging shape stays clean', () => {
    const over = resolveDbPoolConfig({
      DB_POOL_MAX: '10',
      DB_REPLICAS: '4',
      DB_POOL_CEILING: '15',
    });
    expect(over.warnings.join(' ')).toMatch(/pool budget exceeded/);
    expect(over.budget.ceilingSource).toBe('env');
    // infra/compose staging: transaction mode, max5 x2, ceiling20, lock URL set.
    const staging = resolveDbPoolConfig({
      DB_POOL_MODE: 'transaction',
      DB_POOL_MAX: '5',
      DB_REPLICAS: '2',
      DB_POOL_CEILING: '20',
      SCHEDULER_LOCK_DATABASE_URL: 'postgres://user:pass@postgres:5432/db',
    });
    expect(staging.warnings).toEqual([]);
    expect(staging.budget).toMatchObject({ total: 20, headroom: 0 }); // 10 + boot/raw 4 + lock 6
  });

  it('no inference for transaction pooler port, direct host, or transaction mode', () => {
    for (const env of [
      { DATABASE_URL: SUPA_TX },
      { DATABASE_URL: 'postgres://user:pass@db.example.invalid:5432/postgres' },
      {
        DATABASE_URL: SUPA_SESSION,
        DB_POOL_MODE: 'transaction',
        SCHEDULER_LOCK_DATABASE_URL:
          'postgres://user:pass@db.example.invalid:5432/postgres',
      },
    ]) {
      const pool = resolveDbPoolConfig(env);
      expect(pool.budget.ceiling).toBe(0);
      expect(pool.budget.ceilingSource).toBe('none');
      expect(pool.budget.headroom).toBeNull();
      expect(pool.max).toBe(10);
    }
  });

  it('replicas>1 with unknown ceiling warns unverifiable instead of staying silent', () => {
    const pool = resolveDbPoolConfig({ DB_REPLICAS: '3' });
    expect(pool.max).toBe(10); // no ceiling known: warn, do not guess-clamp
    expect(pool.warnings.join(' ')).toMatch(/pool budget unverifiable:.*= 36/);
  });

  it('explicit DB_POOL_CEILING=0 opt-out is honoured but loud on the session pooler', () => {
    const pool = resolveDbPoolConfig({
      DATABASE_URL: SUPA_SESSION,
      DB_POOL_CEILING: '0',
      DB_REPLICAS: '4',
    });
    expect(pool.budget.ceiling).toBe(0);
    expect(pool.max).toBe(10);
    expect(pool.warnings.join(' ')).toMatch(
      /DB_POOL_CEILING=0 disables the pool budget check/,
    );
  });

  it('invalid ceiling falls back to inferred; invalid max does not block auto-size', () => {
    const pool = resolveDbPoolConfig({
      DATABASE_URL: SUPA_SESSION,
      DB_POOL_CEILING: 'abc',
      DB_POOL_MAX: '0',
      DB_REPLICAS: '2',
    });
    expect(pool.budget.ceiling).toBe(15);
    expect(pool.max).toBe(5);
    expect(pool.warnings.join(' ')).toMatch(
      /DB_POOL_CEILING="abc" is not a usable value/,
    );
    expect(pool.warnings.join(' ')).toMatch(
      /DB_POOL_MAX="0" is not a usable value.*default 10/,
    );
  });

  it('scheduler lock slots: minimum/default 3, ceiling 4, reserve matches the semaphore bound', () => {
    // Nested daily-job + exclusive-task holders + one zombie margin.
    expect(resolveSchedulerLockSlots(undefined)).toBe(3);
    expect(resolveSchedulerLockSlots('')).toBe(3);
    expect(resolveSchedulerLockSlots('abc')).toBe(3);
    expect(resolveSchedulerLockSlots('0')).toBe(3);
    expect(resolveSchedulerLockSlots('-1')).toBe(3);
    expect(resolveSchedulerLockSlots('1')).toBe(3); // raised, not a self-deadlock
    expect(resolveSchedulerLockSlots('2')).toBe(3);
    expect(resolveSchedulerLockSlots('3')).toBe(3);
    expect(resolveSchedulerLockSlots('4')).toBe(4);
    expect(resolveSchedulerLockSlots('99')).toBe(4);
    // Reserve in the budget is the same number the semaphore uses.
    for (const [raw, reserve] of [
      ['1', 3],
      ['4', 4],
    ] as const) {
      const pool = resolveDbPoolConfig({
        SCHEDULER_MAX_CONCURRENT_LOCKS: raw,
      });
      expect(pool.budget.schedulerLockReserve).toBe(reserve);
    }
    // Raising/clamping an operator value is loud, never silent.
    const raised = resolveDbPoolConfig({
      SCHEDULER_MAX_CONCURRENT_LOCKS: '1',
    });
    expect(raised.warnings.join(' ')).toMatch(
      /SCHEDULER_MAX_CONCURRENT_LOCKS="1" adjusted to 3/,
    );
    const clamped = resolveDbPoolConfig({
      SCHEDULER_MAX_CONCURRENT_LOCKS: '99',
    });
    expect(clamped.warnings.join(' ')).toMatch(
      /SCHEDULER_MAX_CONCURRENT_LOCKS="99" adjusted to 4/,
    );
    const exact = resolveDbPoolConfig({
      SCHEDULER_MAX_CONCURRENT_LOCKS: '3',
    });
    expect(exact.warnings.join(' ')).not.toMatch(
      /SCHEDULER_MAX_CONCURRENT_LOCKS/,
    );
  });

  it('auto-sized tiny pool still warns about lock-bound headroom (final max, not default)', () => {
    // 3 replicas on the 15 ceiling: floor((15 - 6) / 3) = 3, and 3
    // pooled lock holders would leave zero user connections.
    const pool = resolveDbPoolConfig({
      DATABASE_URL: SUPA_SESSION,
      DB_REPLICAS: '3',
    });
    expect(pool.max).toBe(3);
    expect(pool.budget.total).toBe(15);
    expect(pool.warnings.join(' ')).toMatch(/auto-sizing DB_POOL_MAX to 3/);
    expect(pool.warnings.join(' ')).toMatch(
      /DB_POOL_MAX=3 leaves little room beside the scheduler lock bound \(up to 3 pooled lock holders\)/,
    );
  });

  it('budget cannot fit even at max=1: loud exceeded, max stays 1', () => {
    const pool = resolveDbPoolConfig({
      DATABASE_URL: SUPA_SESSION,
      DB_REPLICAS: '20',
    });
    expect(pool.max).toBe(1); // minimum footprint; exceeded warning is the signal
    expect(pool.budget.total).toBe(60); // 20x1 + boot 20 + raw 20
    expect(pool.warnings.join(' ')).toMatch(/pool budget exceeded/);
  });
});

describe('D1 intIn: zero/invalid/clamp rewrites are loud, values unchanged', () => {
  it('0 honoured where min=0 with no warning (track-D escape hatches)', () => {
    const pool = resolveDbPoolConfig({
      DB_STATEMENT_TIMEOUT_MS: '0',
      DB_POOL_IDLE_TIMEOUT_MS: '0',
      DB_POOL_MAX_USES: '0',
    });
    expect(pool.extra.statement_timeout).toBeUndefined();
    expect(pool.extra.idleTimeoutMillis).toBe(0);
    // Only the intentional replicas-assumed warning (P2-14).
    expect(pool.warnings.join(' ')).toMatch(
      /pool budget assumes DB_REPLICAS=1/,
    );
    expect(pool.warnings).toHaveLength(1);
    expect(
      resolveScaleConfig({ SCALE_CDN_S_MAXAGE_SEC: '0' }).warnings,
    ).toEqual([]);
  });

  it('0/negative/non-numeric where min>0: default kept, warning names the var', () => {
    const pool = resolveDbPoolConfig({ DB_POOL_MAX: '0', DB_REPLICAS: '0' });
    expect(pool.max).toBe(10);
    expect(pool.budget.replicas).toBe(1);
    expect(pool.budget.replicasAssumed).toBe(true);
    expect(pool.warnings.join(' ')).toMatch(/DB_POOL_MAX="0".*default 10/);
    expect(pool.warnings.join(' ')).toMatch(/DB_REPLICAS="0".*default 1/);
    const neg = resolveDbPoolConfig({ DB_POOL_CONNECT_TIMEOUT_MS: '-5' });
    expect(neg.extra.connectionTimeoutMillis).toBe(5000);
    expect(neg.warnings.join(' ')).toMatch(/DB_POOL_CONNECT_TIMEOUT_MS="-5"/);
    const cfg = resolveScaleConfig({ SCALE_QUEUE_CONCURRENCY: '0' });
    expect(cfg.queueConcurrency).toBe(8);
    expect(cfg.warnings.join(' ')).toMatch(
      /SCALE_QUEUE_CONCURRENCY="0".*default 8/,
    );
  });

  it('clamp/floor adjustments warn with the adjusted value', () => {
    const pool = resolveDbPoolConfig({
      DB_POOL_MAX: '500',
      DB_POOL_CONNECT_TIMEOUT_MS: '50.9',
    });
    expect(pool.max).toBe(50);
    expect(pool.extra.connectionTimeoutMillis).toBe(100);
    expect(pool.warnings.join(' ')).toMatch(/DB_POOL_MAX="500" adjusted to 50/);
    expect(pool.warnings.join(' ')).toMatch(
      /DB_POOL_CONNECT_TIMEOUT_MS="50\.9" adjusted to 100/,
    );
  });

  it('defaults unchanged and warning-free (candidate behaviour)', () => {
    const pool = resolveDbPoolConfig({});
    expect(pool.extra).toMatchObject({
      max: 10,
      connectionTimeoutMillis: 5000,
      idleTimeoutMillis: 30000,
      statement_timeout: 30000,
    });
    expect(pool.warnings.join(' ')).toMatch(
      /pool budget assumes DB_REPLICAS=1/,
    );
    expect(pool.warnings).toHaveLength(1);
    expect(pool.budget).toMatchObject({
      replicas: 1,
      replicasAssumed: true,
      ceiling: 0,
      total: 12,
      headroom: null,
    });
  });
});
