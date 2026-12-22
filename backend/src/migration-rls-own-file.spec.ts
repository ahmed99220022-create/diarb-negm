// Task D regression (2026-12-14): AGENTS.md rule — every new table
// enables RLS in its own migration. Static audit of every chained
// migration file: each CREATE TABLE must enable RLS in the same file
// (explicit ALTER TABLE ... ENABLE ROW LEVEL SECURITY, or a dynamic
// same-file sweep that names the table). The only exceptions are the
// 4 legacy tables created before the rule in already-applied,
// checksum-immutable files; those must stay covered by the
// taskd-legacy-tables-rls.sql chain file (adv8 P2-6: chain
// position ~46 of 107 -- NOT immediately before the sweep any
// more; the chain-end deny-all sweep 59 + convergent re-assert
// remain the backstop).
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
  // Adv5-backup P2-2: strip comment lines FIRST. The old regex
  // stopped at the first ')' — which sits inside a chain comment
  // (money-adv3) — so only 71 of 88 entries were ever checked,
  // incl. NOT auth-extra-phone-claims.sql (the newest table).
  const src = readFileSync(join(MIGRATIONS, 'run-all.sh'), 'utf8')
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');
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

  it('chain extraction reaches the tail (adv5-backup P2-2 regression)', () => {
    const files = chainFiles();
    // The entries after the old truncation point must be present,
    // and every .sql named on its own line in run-all.sh must be
    // extracted (no silent tail loss ever again).
    for (const tail of [
      'auth-extra-phone-claims.sql',
      'action-idempotency.sql',
      'capacity-extra-indexes.sql',
      'rls-deny-all-tables.sql',
    ]) {
      expect(files).toContain(tail);
    }
    const src = readFileSync(join(MIGRATIONS, 'run-all.sh'), 'utf8');
    const named = [...src.matchAll(/^\s+([A-Za-z0-9_.-]+\.sql)\s*$/gm)].map(
      (m) => m[1],
    );
    for (const name of named) expect(files).toContain(name);
    expect(files.length).toBeGreaterThanOrEqual(named.length);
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

  it('every CREATE TABLE is REVOKE-covered in its file or the immediate next chain file (legacy allowlist exempt)', () => {
    // stage6 DB NOT-RUN closure (2026-12-22): 14 creating files had
    // RLS in-file but no REVOKE (ai-product-image-variants + 13
    // others); the creators are checksum-immutable, so each got an
    // early-REVOKE companion immediately after it (57A pattern).
    // This locks the posture: a future creator without an in-file
    // REVOKE must add its companion as the very next chain entry,
    // not rely on the chain-end sweep. Legacy allowlist tables are
    // covered by the early dynamic sweep + taskd file instead.
    const files = chainFiles();
    const violations: string[] = [];
    files.forEach((file, idx) => {
      const sql = readFileSync(join(MIGRATIONS, file), 'utf8').replace(
        /--.*$/gm,
        '',
      );
      const next =
        idx + 1 < files.length
          ? readFileSync(join(MIGRATIONS, files[idx + 1]), 'utf8').replace(
              /--.*$/gm,
              '',
            )
          : '';
      for (const m of sql.matchAll(
        /CREATE TABLE (?:IF NOT EXISTS )?(?:public\.)?"?([A-Za-z0-9_]+)"?/gi,
      )) {
        const table = m[1];
        if (LEGACY_ALLOWLIST.has(`${file}:${table}`)) continue;
        const inFile =
          /\bREVOKE\b/i.test(sql) &&
          (sql.includes(table) || /pg_tables|information_schema/i.test(sql));
        const inNext = /\bREVOKE\b/i.test(next) && next.includes(table);
        if (!inFile && !inNext) violations.push(`${file}:${table}`);
      }
    });
    expect(violations).toEqual([]);
  });
});
