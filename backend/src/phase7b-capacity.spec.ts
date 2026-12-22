// Phase7-B capacity/scale foundations (off canonical f1cac0e).
// Local synthetic only: config-resolution and fail-closed boot
// gates. No Redis, no network, no capacity claim — staged proof
// lives in load/README.md + docs/phase7-capacity-plan.md.
import { resolveScaleConfig, resolveDbPoolConfig } from './scale/scale-config';
import { assertProductionConfig } from './prod-env';
import { schedulerEnabledFromEnv } from './people/subscription-scheduler.service';
import {
  resolveRealtimeSseMaxConnections,
  REALTIME_SSE_MAX_CONNECTIONS_DEFAULT,
  REALTIME_SSE_MAX_CONNECTIONS_CEILING,
} from './push/realtime-capacity';

const prodBase = {
  NODE_ENV: 'production',
    PLATFORM_BACKUP_ENABLED: 'true',
    BACKUP_ENCRYPTION_REQUIRED: 'true',
    BACKUP_ENCRYPTION_KEY: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa=',
  JWT_SECRET: 'kX9mQ2vR8nL4pW7zY3bN6cF1hJ5sD0gA9eT2uI8oP4q',
  DATABASE_URL: 'postgres://u:p@db.example.com:5432/app',
  MAIL_HOST: 'smtp.example.com',
};

describe('Phase7-B: flags OFF = shipped single-instance behaviour', () => {
  it('empty env: every scale flag off, no warnings, pool max=10', () => {
    const cfg = resolveScaleConfig({});
    expect(cfg).toMatchObject({
      redisEnabled: false,
      cacheEnabled: false,
      rateLimitRedis: false,
      sseRedis: false,
      queueEnabled: false,
      cdnEnabled: false,
      queueConcurrency: 8,
      queueMaxPending: 10000,
      warnings: [],
    });
    const pool = resolveDbPoolConfig({});
    expect(pool.max).toBe(10);
    expect(pool.budget).toMatchObject({
      replicas: 1,
      replicasAssumed: true,
      total: 12, // + raw-client reserve (reliability7 P2-7)
    });
  });

  it('queue ON without Redis warns in-process/per-replica/not durable', () => {
    const cfg = resolveScaleConfig({ SCALE_QUEUE_ENABLED: 'true' });
    expect(cfg.queueEnabled).toBe(true);
    expect(cfg.warnings.join(' ')).toMatch(
      /in-process queue only.*lost on restart/,
    );
    const shared = resolveScaleConfig({
      SCALE_QUEUE_ENABLED: 'true',
      SCALE_REDIS_ENABLED: 'true',
      REDIS_URL: 'redis://127.0.0.1:6379',
    });
    expect(shared.warnings.join(' ')).not.toMatch(/in-process queue only/);
  });
});

describe('Phase7-B: orphan Redis sub-flags refuse production boot', () => {
  it.each(['SCALE_SSE_REDIS', 'SCALE_RATE_LIMIT_REDIS', 'SCALE_CACHE_ENABLED'])(
    '%s=true without SCALE_REDIS_ENABLED throws, naming the flag',
    (sub) => {
      expect(() =>
        assertProductionConfig({ ...prodBase, [sub]: 'true' }),
      ).toThrow(new RegExp(`${sub}=true requires SCALE_REDIS_ENABLED`));
    },
  );

  it('sub-flags with master + TLS Redis boot; queue alone boots (documented in-process mode)', () => {
    expect(() =>
      assertProductionConfig({
        ...prodBase,
        SCALE_REDIS_ENABLED: 'true',
        REDIS_URL: 'rediss://cache.example.com:6379',
        SCALE_SSE_REDIS: 'true',
        SCALE_RATE_LIMIT_REDIS: 'true',
      }),
    ).not.toThrow();
    expect(() =>
      assertProductionConfig({
        ...prodBase,
        SCALE_QUEUE_ENABLED: 'true',
      }),
    ).not.toThrow();
    expect(() => assertProductionConfig({ ...prodBase })).not.toThrow();
  });
});

describe('Phase7-B: pool sizing across replica counts (budget formula)', () => {
  it('Supabase session ceiling 15: 2 replicas auto-size default max 10 -> 5 (per-replica reserves)', () => {
    const pool = resolveDbPoolConfig({
      DATABASE_URL: 'postgres://u:p@aws-0.pooler.supabase.com:5432/postgres',
      DB_REPLICAS: '2',
    });
    expect(pool.budget.ceiling).toBe(15);
    expect(pool.max).toBe(5); // floor((15-4 boot+raw reserves)/2)
    expect(pool.budget.total).toBeLessThanOrEqual(15);
    expect(pool.warnings.join(' ')).toMatch(/auto-sizing/);
  });

  it('explicit max is kept but budget-exceeded warning fires (operator intent)', () => {
    const pool = resolveDbPoolConfig({
      DB_POOL_MAX: '10',
      DB_REPLICAS: '10',
      DB_POOL_CEILING: '50',
      SCHEDULER_LOCK_DATABASE_URL: 'postgres://x/y',
    });
    expect(pool.max).toBe(10);
    expect(pool.budget.total).toBe(150); // 10x10 + boot 10 + raw 10 + lock 10x3
    expect(pool.budget.headroom).toBe(-100);
    expect(pool.warnings.join(' ')).toMatch(/pool budget exceeded/);
  });

  it('replicas>1 with unknown ceiling warns unverifiable, never silent', () => {
    const pool = resolveDbPoolConfig({ DB_REPLICAS: '4' });
    expect(pool.budget.ceiling).toBe(0);
    expect(pool.warnings.join(' ')).toMatch(/pool budget unverifiable/);
  });

  it('transaction mode without dedicated lock URL warns (advisory locks unsafe)', () => {
    expect(
      resolveDbPoolConfig({ DB_POOL_MODE: 'transaction' }).warnings.join(' '),
    ).toMatch(/SCHEDULER_LOCK_DATABASE_URL/);
  });
});

describe('Phase7-B: scheduler + SSE per-process bounds', () => {
  it('SCHEDULER_ENABLED: unset/true-ish on, false-ish and typos fail closed (API-only)', () => {
    expect(schedulerEnabledFromEnv(undefined)).toBe(true);
    expect(schedulerEnabledFromEnv('true')).toBe(true);
    for (const v of ['false', '0', 'no', 'off', 'flase', 'api-only']) {
      expect(schedulerEnabledFromEnv(v)).toBe(false);
    }
  });

  it('SSE ceiling: default 1000/process (capacity P2-8), invalid=default, never unlimited, hard cap 50000', () => {
    expect(resolveRealtimeSseMaxConnections({})).toBe(
      REALTIME_SSE_MAX_CONNECTIONS_DEFAULT,
    );
    expect(
      resolveRealtimeSseMaxConnections({ REALTIME_SSE_MAX_CONNECTIONS: 'abc' }),
    ).toBe(REALTIME_SSE_MAX_CONNECTIONS_DEFAULT);
    expect(
      resolveRealtimeSseMaxConnections({
        REALTIME_SSE_MAX_CONNECTIONS: '999999999',
      }),
    ).toBe(REALTIME_SSE_MAX_CONNECTIONS_CEILING);
  });
});
