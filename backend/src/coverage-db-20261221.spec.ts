// Coverage-DB fixes (2026-12-21): pins the adv coverage
// DB/migrations report items (9P1/12P2) that this branch owns.
// Items already fixed by fix/sec-backup-adv6-20261221 @b9429317
// (fresh-schema byte restore, fk-classification waitlist rows,
// orphan-scan assignedUserId + waitlist/wallet rows, numeric
// CHECKs, menuSection/batchCode length) are pinned by their own
// specs; this file pins the remainder. File contents + pure
// functions only, no DB connection.
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  EXCLUDED_TABLES,
  EXCLUDED_TABLE_REASONS,
} from './backup/backup.service';
import {
  RESTORE_CLEAR_TABLES,
  RESTORE_OPTIONAL_TABLES,
  RESTORE_PRESERVE_TABLES,
  restoreCompatibilityProblems,
  type RestoreDoc,
} from './backup/backup-restore';

const MIG = join(__dirname, '..', 'migrations');
const read = (...p: string[]) => readFileSync(join(MIG, ...p), 'utf8');
const convergent = read('coverage-db-convergent.sql');
const runAll = read('run-all.sh');
const verify = read('verify-chain.sh');
const readme = read('README.md');

describe('coverage-db convergent wiring (P1-4/P1-7/P1-8)', () => {
  it('is convergent in run-all, mirrored in verify-chain and README', () => {
    const conv = runAll.slice(runAll.indexOf('CONVERGENT=('));
    expect(conv).toContain('coverage-db-convergent.sql');
    // Deny-all sweep dual-listed convergent (P2-1).
    expect(conv).toContain('rls-deny-all-tables.sql');
    expect(verify).toContain('coverage-db-convergent.sql');
    expect(verify).toContain('CONVERGENT_ONLY_COUNT=4');
    expect(readme).toContain('coverage-db-convergent.sql');
  });

  it('re-checks every conditional unique guard with a repeating warning', () => {
    for (const idx of [
      'UQ_settlements_vendor_period',
      'UQ_couriers_user_id',
      'UQ_users_email_lower',
      'UQ_team_invitations_pending',
    ]) {
      expect(convergent).toContain(idx);
    }
    expect(convergent).toContain('this warning repeats every run-all');
    // Never deletes/merges duplicate rows to force an index.
    expect(convergent).not.toMatch(/DELETE FROM|TRUNCATE/i);
  });

  it('carries status CHECKs for the core status columns, NOT VALID', () => {
    const names = [...convergent.matchAll(/'(CK_cov_\w+)'/g)].map(
      (m) => m[1],
    );
    expect(names.length).toBe(46); // 40 status + 6 date-format
    expect(new Set(names).size).toBe(names.length);
    for (const n of names) expect(n.length).toBeLessThanOrEqual(63);
    for (const core of [
      'CK_cov_users_status',
      'CK_cov_vendors_status',
      'CK_cov_orders_status',
      'CK_cov_orders_paymentStatus',
      'CK_cov_orders_receiptStatus',
      'CK_cov_bookings_status',
      'CK_cov_couriers_availability',
      'CK_cov_deliveries_status',
      'CK_cov_subscriptions_status',
      'CK_cov_payment_receipts_status',
      'CK_cov_refund_requests_status',
      'CK_cov_commission_statements_status',
      'CK_cov_settlements_status',
      'CK_cov_booking_waitlist_status',
      'CK_cov_platform_backups_status',
    ]) {
      expect(names).toContain(core);
    }
    expect(convergent).toContain('NOT VALID');
    // Derived display states are not stored values (the header
    // comment names it; no CHECK row may carry it).
    expect(convergent).not.toContain("''awaiting_customer_confirmation''");
  });

  it('stage5 DB audit P1: CHECK convergence compares definitions, not just names', () => {
    // A DB that applied this file before 'expired' joined
    // CK_cov_service_requests_status kept the old constraint
    // forever under name-existence checks; the token + re-run
    // changed nothing and expired writes failed the CHECK
    // (proven on isolated PG 16, 2026-12-22). The loop must
    // compare the live literal set and drop + re-add on drift.
    expect(convergent).toContain("'expired'");
    expect(convergent).toContain('pg_get_constraintdef');
    expect(convergent).toContain('want_lits IS DISTINCT FROM have_lits');
    expect(convergent).toContain('DROP CONSTRAINT %I');
    expect(convergent).not.toContain(
      'AND NOT EXISTS (SELECT 1 FROM pg_constraint\n                        WHERE conname = ck.conname)',
    );
  });

  it('validate-attempts every NOT VALID constraint and drops the duplicate FK', () => {
    expect(convergent).toContain("contype IN ('f', 'c')");
    expect(convergent).toContain('VALIDATE CONSTRAINT');
    expect(convergent).toContain(
      'DROP CONSTRAINT "FK_dbh_platform_backup_chunks_backupId"',
    );
    const hardening = read('ultimate-db-hardening.sql');
    expect(hardening).not.toContain(
      "'FK_dbh_platform_backup_chunks_backupId')",
    );
    expect(hardening).toContain('FK_platform_backup_chunks_backup');
  });

  it('validate-constraints.sql covers all NOT VALID, not a prefix list', () => {
    const v = read('validation', 'validate-constraints.sql');
    expect(v).toContain("connamespace = 'public'::regnamespace");
    expect(v).not.toContain("conname LIKE 'FK_dbh");
  });
});

describe('coverage-db backup classification (P1-9)', () => {
  it('session/OTP/lockout hashes are excluded from backups with reasons', () => {
    for (const t of [
      'auth_sessions',
      'auth_refresh_tokens',
      'otp_codes',
      'logout_nonces',
      'auth_lockout_counters',
    ]) {
      expect(EXCLUDED_TABLES).toContain(t);
      expect(EXCLUDED_TABLE_REASONS[t]).toBeTruthy();
      // Still preserved+cleared on in-app restore.
      expect(RESTORE_PRESERVE_TABLES).toContain(t);
      expect(RESTORE_CLEAR_TABLES).toContain(t);
    }
    for (const t of EXCLUDED_TABLES) {
      expect(EXCLUDED_TABLE_REASONS[t]).toBeTruthy();
    }
  });

  it('booking_waitlist: old backups restorable, current rows preserved', () => {
    expect(RESTORE_OPTIONAL_TABLES).toContain('booking_waitlist');
    // Normal app data when the backup carries it (adv6 decision).
    expect(RESTORE_PRESERVE_TABLES).not.toContain('booking_waitlist');
    expect(EXCLUDED_TABLES).not.toContain('booking_waitlist');
    const cols = [{ name: 'id', type: 'uuid' }];
    const doc = {
      manifest: { tables: [{ name: 'users', columns: cols }] },
      tables: { users: [] },
    } as unknown as RestoreDoc;
    const current = new Map([
      ['users', cols],
      ['booking_waitlist', cols],
    ]);
    expect(restoreCompatibilityProblems(doc, current)).toEqual([]);
    // A non-optional missing table still rejects.
    const withOrders = new Map([...current, ['orders', cols]]);
    expect(restoreCompatibilityProblems(doc, withOrders).join(' ')).toMatch(
      /orders/,
    );
  });

  it('restore tool never inserts auth runtime rows and recreates them empty', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const tool = require('../tools/restore-backup.js') as {
      RUNTIME_CLEAR_TABLES: string[];
      AUTH_RUNTIME_TABLES: string[];
      AUTH_RUNTIME_DDL: string;
      authRuntimeTablesToCreate: (n: string[]) => string[];
    };
    for (const t of tool.AUTH_RUNTIME_TABLES) {
      expect(tool.RUNTIME_CLEAR_TABLES).toContain(t);
      expect(tool.AUTH_RUNTIME_DDL).toContain(
        `CREATE TABLE IF NOT EXISTS public.${t}`,
      );
      expect(tool.AUTH_RUNTIME_DDL).toContain(
        `ALTER TABLE public.${t} ENABLE ROW LEVEL SECURITY`,
      );
    }
    expect(tool.authRuntimeTablesToCreate(['users'])).toEqual(
      tool.AUTH_RUNTIME_TABLES,
    );
    expect(
      tool.authRuntimeTablesToCreate([...tool.AUTH_RUNTIME_TABLES]),
    ).toEqual([]);
  });
});

describe('coverage-db parity/docs (P1-6/P2-4/P2-5/P2-6/P2-7)', () => {
  it('audit search columns are unbounded varchar everywhere', () => {
    for (const f of ['audit-hash-chain.sql', 'capacity-extra-prep.sql']) {
      const sql = read(f);
      expect(sql).not.toContain('"actorName" varchar(255)');
      expect(sql).not.toContain('"resourceName" varchar(255)');
    }
    const ts = readFileSync(join(__dirname, 'audit-hash-chain.ts'), 'utf8');
    expect(ts).not.toContain('"actorName" varchar(255)');
  });

  it('extra migrations are empty-DB guarded', () => {
    expect(read('i18n-extra-columns.sql')).not.toMatch(
      /^ALTER TABLE public\./m,
    );
    expect(read('assistant-extra-20261221.sql')).not.toMatch(
      /^ALTER TABLE public\./m,
    );
    expect(read('services-extra-20261221.sql')).toContain(
      "to_regclass('public.service_requests')",
    );
  });

  it('catalog AI-image definition matches the final assistant state', () => {
    const catalog = read('catalog-extra-ai-image-states.sql');
    expect(catalog).toContain("'expired'");
    expect(catalog).toContain('"imageData" text,');
    expect(catalog).not.toContain('"imageData" text NOT NULL');
  });

  it('hot-path relationship indexes exist in capacity-extra', () => {
    const cap = read('capacity-extra-indexes.sql');
    for (const idx of [
      'idx_cap_categories_parent',
      'idx_cap_addresses_zone',
      'idx_cap_orders_address',
      'idx_cap_orders_delivery_group',
      'idx_cap_resources_category',
      'idx_cap_resources_assigned',
      'idx_cap_fee_matrix_destination',
      'idx_cap_favorites_target',
    ]) {
      expect(cap).toContain(idx);
    }
  });

  it('counts/docs agree: fk _classes, orphan header, README order', () => {
    const manifest = JSON.parse(read('fk-classification.json')) as {
      _classes: Record<string, string>;
      _counts: Record<string, number>;
    };
    expect(manifest._classes['B-uuid-ready']).toContain('(36)'); // +wallet_ledger.reversesEntryId +orders.couponId (semantic2)
    expect(manifest._classes['C-varchar-convert-first']).toContain('(112)'); // +4 late-classified stage3 columns (semantic2)
    expect(manifest._classes['D-non-fk']).toContain('(24)');
    const orphan = read('validation', 'orphan-scan.sql');
    expect(orphan).toContain('197 scanned in all'); // +7 semantic2 rows
    expect(readme.indexOf('emergency-delegation.sql')).toBeLessThan(
      readme.indexOf('gap-ops-d-delivery-snapshots.sql'),
    );
    expect(readme).not.toContain('none\n  deletes data');
    expect(readme).toContain('Data-changing migrations exist');
  });

  it('schema_migrations grants are revoked at creation in run-all', () => {
    expect(runAll).toContain(
      'REVOKE ALL ON TABLE schema_migrations FROM PUBLIC',
    );
  });
});
