// DB constraints coverage (Task E audit 2026-12-14).
//
// The fk-classification manifest classified the 6 auth/session
// relationship columns as class B (uuid-ready, CASCADE/SET NULL),
// but no migration ever created those FKs and orphan-scan.sql did
// not scan them: deleting a user/session left live auth_sessions /
// auth_refresh_tokens / logout_nonces orphans, invisible to the
// validation tooling. Likewise 21 count/duration/size/version
// numeric columns had no domain CHECK. This spec pins the
// invariants so the next classified column cannot drift the same
// way. Metadata + file contents only, no DB connection.
import { readFileSync } from 'fs';
import { join } from 'path';
import { DataSource } from 'typeorm';
import { ALL_ENTITIES } from './entities';

const MIG = join(__dirname, '..', 'migrations');
const hardening = readFileSync(join(MIG, 'ultimate-db-hardening.sql'), 'utf8');
const orphanScan = readFileSync(
  join(MIG, 'validation', 'orphan-scan.sql'),
  'utf8',
);
const manifest = JSON.parse(
  readFileSync(join(MIG, 'fk-classification.json'), 'utf8'),
) as {
  columns: {
    table: string;
    column: string;
    target: string | null;
    class: string;
    deletePolicy: string;
  }[];
};

// ('table', 'column', 'target', 'ON DELETE ...', 'FK_dbh_...') rows.
const fkRows = [
  ...hardening.matchAll(
    /\('(\w+)', '(\w+)', '(\w+)', '(SET NULL|CASCADE|RESTRICT)', '(FK_dbh_\w+)'\)/g,
  ),
].map((m) => ({
  table: m[1],
  column: m[2],
  target: m[3],
  onDelete: m[4],
  name: m[5],
}));

// ('table', 'column', 'expr', 'CK_dbh_...') rows.
const ckRows = [
  ...hardening.matchAll(/\('(\w+)', '(\w+)', '[^']*', '(CK_dbh_\w+)'\)/g),
].map((m) => ({ table: m[1], column: m[2], name: m[3] }));

describe('db constraints coverage', () => {
  it('every class-B column has an FK_dbh constraint with its classified delete policy', () => {
    const classB = manifest.columns.filter((c) => c.class === 'B-uuid-ready');
    expect(classB.length).toBe(36); // +wallet_ledger.reversesEntryId +orders.couponId (semantic2)
    for (const c of classB) {
      // Coverage P2-9: platform_backup_chunks.backupId is the one
      // class-B column whose FK is NOT FK_dbh_-owned —
      // FK_platform_backup_chunks_backup (platform-backup.sql,
      // recreated convergently in ultimate-db-hardening.sql) is
      // the single owner; a second FK_dbh_ twin only had to be
      // kept in sync by hand.
      if (c.table === 'platform_backup_chunks' && c.column === 'backupId') {
        expect(hardening).toContain('FK_platform_backup_chunks_backup');
        expect(
          fkRows.find((f) => f.table === c.table && f.column === c.column),
        ).toBeUndefined();
        continue;
      }
      const fk = fkRows.find(
        (f) => f.table === c.table && f.column === c.column,
      );
      expect(fk).toBeDefined();
      expect(fk!.target).toBe(c.target);
      expect(fk!.onDelete).toBe(c.deletePolicy);
    }
    // No unclassified hardening FK either (34 class-B minus the
    // platform_backup_chunks exception above).
    expect(fkRows.length).toBe(classB.length - 1);
  });

  it('orphan-scan covers every column with a single parent table', () => {
    const scanned = new Set(
      [...orphanScan.matchAll(/SELECT '(\w+)','(\w+)','(\w+)','([^']+)'/g)].map(
        (m) => `${m[1]}.${m[2]}`,
      ),
    );
    // All A/B/C/E rows, plus users.customRoleId (the one D row with
    // a parent table). The other 21 D rows are polymorphic /
    // grouping / zone-enum with no parent to scan against.
    const expected = manifest.columns
      .filter((c) => c.class !== 'D-non-fk' || c.target !== null)
      .map((c) => `${c.table}.${c.column}`);
    expect(expected.length).toBe(197); // +7 semantic2 rows (reversesEntryId + 6 late-classified); was 190: // +content_translations.reviewedBy +auth-extra phone_claims (2) +booking_waitlist (4) +wallet_ledger.bookingId scan row (adv6; pin was stale by 1); entityId is D polymorphic, unscanned
    expect([...scanned].sort()).toEqual([...expected].sort());
  });

  it('orphan-scan platform_backup rows are EXECUTE-guarded (restored DB lacks them)', () => {
    // platform_backups/platform_backup_chunks are excluded from
    // backups, so a restored DB has neither table; a plain
    // INSERT..SELECT dies at parse time despite the to_regclass
    // WHERE guard. Those two rows must stay dynamic.
    const rows = orphanScan
      .split('\n')
      .filter((l) => l.includes("SELECT 'platform_backup"));
    expect(rows.length).toBe(2);
    for (const r of rows) {
      expect(r).toContain('EXECUTE $orphan_stmt$');
      expect(r).not.toMatch(/^INSERT INTO dbh_orphan_scan/);
    }
  });

  it('every numeric entity column has a CHECK or is signed-by-design', async () => {
    // points: signed ledger (+earn / -redeem/reverse/expire) with
    // its own points <> 0 CHECK in migration + entity @Check.
    const signedByDesign = new Set([
      'wallet_ledger.amount',
      'settlements.net',
      'settlement_lines.amount', // RC-F1 signed source lines (+paid / -refund/commission/prior/reserved)
      'points_ledger_entries.points',
    ]);
    const checked = new Set(ckRows.map((c) => `${c.table}.${c.column}`));
    const ds = new DataSource({
      type: 'postgres',
      entities: ALL_ENTITIES,
      synchronize: false,
    });
    await (
      ds as unknown as { buildMetadatas(): Promise<void> }
    ).buildMetadatas();
    const numericTypes = new Set([
      'numeric',
      'decimal',
      'int',
      'integer',
      'bigint',
      'smallint',
      'float',
      'double',
      'real',
      'money',
    ]);
    const uncovered: string[] = [];
    for (const meta of ds.entityMetadatas) {
      for (const col of meta.columns) {
        if (!numericTypes.has(String(col.type))) continue;
        const key = `${meta.tableName}.${col.databaseName}`;
        if (!checked.has(key) && !signedByDesign.has(key)) uncovered.push(key);
      }
    }
    expect(uncovered).toEqual([]);
    // Signed columns must stay unchecked (a >= 0 CHECK breaks them).
    for (const key of signedByDesign) expect(checked.has(key)).toBe(false);
  });

  it('constraint names are unique and fit the 63-byte identifier limit', () => {
    const names = [...fkRows.map((f) => f.name), ...ckRows.map((c) => c.name)];
    expect(new Set(names).size).toBe(names.length);
    for (const n of names) expect(n.length).toBeLessThanOrEqual(63);
    expect(fkRows.length).toBe(35); // 36 class-B minus platform_backup_chunks (FK_platform_backup_chunks_backup-owned, coverage P2-9)
    expect(ckRows.length).toBe(156); // 150 pre-Adv6 + 5 new Adv6 names + 1 booking_waitlist.guests (164 - 9 duplicate-name Adv6 rows + 1)
  });
});
