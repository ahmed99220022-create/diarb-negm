// Cluster-B layer2 (2026-12-22): the boot ensure must carry the
// exact migration DDL — table, PK arbiter, status check, expiry
// index and RLS in the same step — and run it through ds.query.
// Before this ensure existed, a fresh synchronize DB had no
// action_idempotency_records and owner execute 500'd on the claim.
import {
  ACTION_IDEMPOTENCY_TABLE_DDL,
  ensureActionIdempotencyTable,
} from './action-idempotency-table';

describe('ensureActionIdempotencyTable', () => {
  it('DDL mirrors the migration: table + PK + check + index + RLS', () => {
    expect(ACTION_IDEMPOTENCY_TABLE_DDL).toContain(
      'CREATE TABLE IF NOT EXISTS public.action_idempotency_records',
    );
    expect(ACTION_IDEMPOTENCY_TABLE_DDL).toContain(
      'PRIMARY KEY (actor_id, action_id, idempotency_key)',
    );
    expect(ACTION_IDEMPOTENCY_TABLE_DDL).toContain(
      "CHECK (status IN ('in_progress', 'completed'))",
    );
    expect(ACTION_IDEMPOTENCY_TABLE_DDL).toContain(
      'ALTER TABLE public.action_idempotency_records ENABLE ROW LEVEL SECURITY',
    );
    expect(ACTION_IDEMPOTENCY_TABLE_DDL).toContain(
      'CREATE INDEX IF NOT EXISTS idx_action_idempotency_expires',
    );
    // Idempotent and non-destructive: no DROP/DELETE/TRUNCATE.
    expect(ACTION_IDEMPOTENCY_TABLE_DDL).not.toMatch(
      /DROP|DELETE|TRUNCATE/i,
    );
  });

  it('runs the DDL once through the DataSource', async () => {
    const query = jest.fn().mockResolvedValue([]);
    const ds = { query } as never;
    await expect(ensureActionIdempotencyTable(ds)).resolves.toEqual({
      ensured: true,
    });
    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith(ACTION_IDEMPOTENCY_TABLE_DDL);
  });
});
