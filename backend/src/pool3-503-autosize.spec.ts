// Pool=3 / 503 capacity note (2026-12-22, stage5 kill3 follow-up):
// three replicas on a ceiling of 15 shed registrations with a
// retryable 503 at boot when each pool was 3 (scheduler lock bound
// up to 2 pooled holders beside user requests); pool=4 shed none.
// Explicit DB_POOL_MAX=3 already warned about that. The defect:
// the tiny-pool warning was computed BEFORE the budget auto-size,
// so the exact auto-sized shape (replicas=3, ceiling=15 -> max=3,
// and worse: 4 replicas -> max=1) booted with NO starvation
// warning at all. The warning must describe the FINAL max, and
// the recommended minimum must be a named, documented constant —
// never a silent ceiling raise to reach it.
import {
  DB_POOL_RECOMMENDED_MIN,
  resolveDbPoolConfig,
} from './scale/scale-config';

describe('pool3-503: recommended minimum is named and warned on final max', () => {
  it('recommended minimum beside the pooled scheduler lock is 4', () => {
    expect(DB_POOL_RECOMMENDED_MIN).toBe(4);
  });

  it('auto-size to 3 (replicas=3, ceiling=15) warns below recommended minimum', () => {
    const pool = resolveDbPoolConfig({
      DB_REPLICAS: '3',
      DB_POOL_CEILING: '15',
    });
    expect(pool.max).toBe(3); // ceiling respected, never raised silently
    expect(pool.budget.total).toBe(15);
    expect(pool.warnings.join(' ')).toMatch(/auto-sizing DB_POOL_MAX to 3/);
    expect(pool.warnings.join(' ')).toMatch(
      /below the recommended minimum DB_POOL_MAX>=4/,
    );
    expect(pool.warnings.join(' ')).toMatch(/503/);
  });

  it('auto-size to 1 (replicas=4, ceiling=15) warns starvation on final max', () => {
    const pool = resolveDbPoolConfig({
      DB_REPLICAS: '4',
      DB_POOL_CEILING: '15',
    });
    expect(pool.max).toBe(1);
    expect(pool.warnings.join(' ')).toMatch(
      /below the recommended minimum DB_POOL_MAX>=4/,
    );
    expect(pool.warnings.join(' ')).toMatch(/only pool connection/);
  });

  it('explicit 3 still warns; explicit 4 does not; dedicated lock URL exempts', () => {
    const three = resolveDbPoolConfig({ DB_POOL_MAX: '3' });
    expect(three.warnings.join(' ')).toMatch(
      /below the recommended minimum DB_POOL_MAX>=4/,
    );
    const four = resolveDbPoolConfig({ DB_POOL_MAX: '4' });
    expect(four.warnings.join(' ')).not.toMatch(/recommended minimum/);
    const dedicated = resolveDbPoolConfig({
      DB_REPLICAS: '2',
      DB_POOL_CEILING: '15',
      SCHEDULER_LOCK_DATABASE_URL:
        'postgres://user:pass@db.example.invalid:5432/postgres',
    });
    expect(dedicated.max).toBe(3);
    expect(dedicated.warnings.join(' ')).not.toMatch(/recommended minimum/);
  });
});
