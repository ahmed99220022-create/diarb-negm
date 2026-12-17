// Task D regression (2026-12-14): AGENTS.md rule — every new table
// enables RLS in its own migration. Static audit of every chained
// migration file: each CREATE TABLE must enable RLS in the same file
// (explicit ALTER TABLE ... ENABLE ROW LEVEL SECURITY, or a dynamic
// same-file sweep that names the table). The only exceptions are the
// 4 legacy tables created before the rule in already-applied,
// checksum-immutable files; those must stay covered by the
// taskd-legacy-tables-rls.sql chain file (file 46, immediately before
// the penultimate deny-all sweep so the sweep stays chain-end).
// Editing an applied file to
// add RLS would break its recorded checksum (run-all.sh fails
// closed), so the allowlist below is exact and must never grow: a
// new table without same-file RLS fails this spec.
import { readFileSync } from 'fs';
import { join } from 'path';

const MIGRATIONS = join(__dirname, '..', 'migrations');

const LEGACY_ALLOWLIST = new Map<string, string>([
  ['r2-forms-coupons.sql:coupons', 'coupons'],
  [
    'r35-receipt-partial-unique-index.sql:payment_receipts_r35_backup_20261202',
    'payment_receipts_r35_backup_20261202',
  ],
  [
    'r35-receipt-partial-unique-index.sql:bookings_r35_backup_20261202',
    'bookings_r35_backup_20261202',
  ],
  [
    'r35-receipt-partial-unique-index.sql:orders_r35_backup_20261202',
    'orders_r35_backup_20261202',
  ],
]);

function chainFiles(): string[] {
  const src = readFileSync(join(MIGRATIONS, 'run-all.sh'), 'utf8');
  const files: string[] = [];
  for (const block of src.matchAll(/(?:FILES|CONVERGENT)=\(([^)]*)\)/g)) {
    files.push(
      ...[...block[1].matchAll(/([A-Za-z0-9_.-]+\.sql)/g)].map((m) => m[1]),
    );
  }
  return files;
}

describe('migration RLS in own file (AGENTS.md rule)', () => {
  it('every CREATE TABLE in a chained file enables RLS in that file (exact legacy allowlist only)', () => {
    const violations: string[] = [];
    let creates = 0;
    for (const file of chainFiles()) {
      const sql = readFileSync(join(MIGRATIONS, file), 'utf8').replace(
        /--.*$/gm,
        '',
      );
      for (const m of sql.matchAll(
        /CREATE TABLE (?:IF NOT EXISTS )?(?:public\.)?"?([A-Za-z0-9_]+)"?/gi,
      )) {
        creates += 1;
        const table = m[1];
        const explicit = new RegExp(
          `ALTER TABLE (?:IF EXISTS )?(?:public\\.)?"?${table}"?\\s+ENABLE ROW LEVEL SECURITY`,
          'i',
        ).test(sql);
        const dynamicSweep =
          /ENABLE ROW LEVEL SECURITY/i.test(sql) &&
          new RegExp(`['"]${table}['"]`).test(sql);
        if (
          !explicit &&
          !dynamicSweep &&
          !LEGACY_ALLOWLIST.has(`${file}:${table}`)
        ) {
          violations.push(`${file}:${table}`);
        }
      }
    }
    expect(creates).toBeGreaterThan(0);
    expect(violations).toEqual([]);
  });

  it('legacy allowlist tables are covered by taskd-legacy-tables-rls.sql in the chain', () => {
    expect(chainFiles()).toContain('taskd-legacy-tables-rls.sql');
    const fix = readFileSync(
      join(MIGRATIONS, 'taskd-legacy-tables-rls.sql'),
      'utf8',
    );
    expect(fix).toMatch(/ENABLE ROW LEVEL SECURITY/);
    for (const table of LEGACY_ALLOWLIST.values()) {
      expect(fix).toContain(`'${table}'`);
    }
  });
});
