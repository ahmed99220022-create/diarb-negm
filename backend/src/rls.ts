// RLS enforcement at boot (Round 4, 2026-12-09) — root-cause fix for the
// round-3 incident: backend/migrations/r3-new-tables-rls.sql never ran on
// boot because NOTHING runs it. There is no migration runner in the boot
// path (Railway CMD is plain `node dist/main.js`), the runtime image does
// not even contain migrations/ or psql, and run-all.sh is only ever run by
// hand. The RLS for the 16 new round-3 tables had to be fixed by hand from
// the Supabase dashboard. From this round on, the backend enforces RLS
// itself on every boot: one idempotent
// `ALTER TABLE "<table>" ENABLE ROW LEVEL SECURITY` per entity table,
// derived from TypeORM metadata so a new table can never ship without it.
// No policies, no FORCE — the same posture as the 2026-12-02 fix on all
// 45 tables: the public REST API cannot read/write them, and the backend
// connects as table owner so it bypasses RLS. Per-table failures are
// collected and reported, never fatal: a failure here must never fail
// the boot.
import type { DataSource } from 'typeorm';

export async function enforceRlsOnAllTables(ds: DataSource): Promise<{
  tables: number;
  alreadyEnabled: number;
  enabled: number;
  failed: string[];
}> {
  const names = [...new Set(ds.entityMetadatas.map((m) => m.tableName))].sort();
  let alreadyEnabled = 0;
  let enabled = 0;
  const failed: string[] = [];
  for (const table of names) {
    try {
      const rows: Array<{ rowsecurity: boolean }> = await ds.query(
        'SELECT rowsecurity FROM pg_tables WHERE schemaname = $1 AND tablename = $2',
        ['public', table],
      );
      if (rows.length === 0) {
        // synchronize has not created this table (yet) — nothing to
        // enable; the next boot retries. Never fatal.
        failed.push(`${table}: missing`);
        continue;
      }
      if (rows[0].rowsecurity) {
        alreadyEnabled++;
        continue;
      }
      await ds.query(`ALTER TABLE "${table.replace(/"/g, '""')}" ENABLE ROW LEVEL SECURITY`);
      enabled++;
    } catch (e) {
      failed.push(`${table}: ${(e as Error).message}`);
    }
  }
  return { tables: names.length, alreadyEnabled, enabled, failed };
}
