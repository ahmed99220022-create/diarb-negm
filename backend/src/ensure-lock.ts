// Ensure/boot-ensure concurrency (2026-12-22 sweep): CREATE TABLE /
// INDEX / FUNCTION / POLICY IF NOT EXISTS and check-then-insert
// ensures are NOT concurrency-safe in Postgres — 20 simultaneous
// ensures died with duplicate key on pg_type/pg_class/pg_proc/
// pg_default_acl catalogs (proven live, ensure-concurrency-sweep
// spec), and count-then-insert seeds duplicated rows. The boot
// leader gate serialises the normal multi-replica boot, but NOT
// synchronize-on boots (gate bypassed by design), BOOT_LEADER_GATE=off,
// a leader whose lock heartbeat died mid-boot, or runtime ensures
// (backup schema, subscription terms, delivery company) that any
// replica can trigger on first use. Serialize each ensure under a
// session advisory lock on a dedicated connection; unit fakes
// without a runner keep the direct path.
import type { DataSource } from 'typeorm';

export type EnsureQueryable = Pick<DataSource, 'query'> & {
  createQueryRunner?: DataSource['createQueryRunner'];
};

export async function withEnsureAdvisoryLock<T>(
  ds: EnsureQueryable,
  lockKey: string,
  fn: (q: Pick<DataSource, 'query'>) => Promise<T>,
): Promise<T> {
  if (typeof ds.createQueryRunner !== 'function') return fn(ds);
  const runner = ds.createQueryRunner();
  try {
    await runner.connect();
    await runner.query('SELECT pg_advisory_lock(hashtext($1))', [lockKey]);
    try {
      return await fn(runner);
    } finally {
      await runner
        .query('SELECT pg_advisory_unlock(hashtext($1))', [lockKey])
        .catch(() => undefined);
    }
  } finally {
    await runner.release().catch(() => undefined);
  }
}
