// Adv8-backup fixes (2026-12-22, adv report P0=0/P1=2/P2=6):
// P1-1 merged SHA (semantic2/backup7 + verifychain, body-dtos
// union-strictest — proven by git, pinned here only via the
// DTO classes coexisting), P1-2 B2 deletion unapproved
// exception made safe-by-default, P2-1 HEAD-verified delete +
// UI surfacing, P2-2 preview fingerprint covers FK/unique/
// CHECK/RLS/classification, P2-3 legacy RLS gate + early
// sweep, P2-4 classification gate (in semantic2 spec), P2-5
// owner bcrypt shape + mustChangePassword, P2-6 chain recount.
// Pure functions + source pins only: real B2, real restore,
// RTO NOT RUN here (separate approvals).
import * as fs from 'fs';
import * as path from 'path';
import {
  restoreOwnerLockoutProblem,
  restoreOwnerMustChangePassword,
  restoreSchemaFingerprint,
  RESTORE_CLEAR_TABLES,
  RESTORE_OPTIONAL_TABLES,
  RESTORE_PRESERVE_TABLES,
  type RestoreColumn,
  type RestoreDoc,
  type RestoreFingerprintExtras,
} from './backup-restore';
import {
  EXCLUDED_TABLES,
  offsiteDeleteDecision,
} from './backup.service';
import {
  backupAutomationStatus,
  parseBackupAutomationConfig,
} from './backup-automation';

const BACKEND = path.join(__dirname, '..', '..');
const read = (p: string) => fs.readFileSync(p, 'utf8');
const src = (p: string) => read(path.join(__dirname, '..', p));

function docWithOwner(owner: Record<string, unknown>): RestoreDoc {
  return {
    manifest: { tables: [], tables_count: 0, rows_total: 0 },
    tables: { users: [owner] },
  } as unknown as RestoreDoc;
}
const OWNER = {
  id: 'owner-1',
  role: 'admin',
  email: 'owner@example.com',
  status: 'active',
  // Well-formed bcrypt shape ($2b$10$ + 53 chars).
  passwordHash: `$2b$10$${'A'.repeat(53)}`,
};

describe('adv8 P2-5 owner lockout bcrypt shape + mustChangePassword', () => {
  it('accepts a well-formed bcrypt hash', () => {
    expect(
      restoreOwnerLockoutProblem(
        docWithOwner(OWNER),
        'owner-1',
        'owner@example.com',
      ),
    ).toBeNull();
  });
  it.each([
    ['plaintext', 'hunter2'],
    ['truncated bcrypt', '$2b$10$short'],
    ['bad cost', `$2b$99$${'A'.repeat(53)}`],
    ['bad alphabet', `$2b$10$${'!'.repeat(53)}`],
    ['sha256 hex', 'a'.repeat(64)],
  ])('refuses non-bcrypt hash: %s', (_label, passwordHash) => {
    const problem = restoreOwnerLockoutProblem(
      docWithOwner({ ...OWNER, passwordHash }),
      'owner-1',
      'owner@example.com',
    );
    expect(problem).toContain('not a valid bcrypt hash');
  });
  it('mustChangePassword is named, absent/false is not', () => {
    expect(
      restoreOwnerMustChangePassword(
        docWithOwner({ ...OWNER, mustChangePassword: true }),
        'owner-1',
        'owner@example.com',
      ),
    ).toBe(true);
    expect(
      restoreOwnerMustChangePassword(
        docWithOwner({ ...OWNER, mustChangePassword: false }),
        'owner-1',
        'owner@example.com',
      ),
    ).toBe(false);
    expect(
      restoreOwnerMustChangePassword(
        docWithOwner(OWNER),
        null,
        'owner@example.com',
      ),
    ).toBe(false);
    const restore = src('backup/backup-restore.ts');
    expect(restore).toContain('ownerMustChangePassword,');
    expect(restore).toContain('mustChangePassword) — هتسجل دخول عادي');
    expect(restore).toContain('forced password change (mustChangePassword)');
  });
});

describe('adv8 P2-2 preview fingerprint covers constraints/RLS/classification', () => {
  const cols = new Map<string, RestoreColumn[]>([
    ['users', [{ name: 'id', type: 'uuid', nullable: false }]],
  ]);
  const base: RestoreFingerprintExtras = {
    foreignKeys: [
      {
        table: 'orders',
        constraint: 'FK_orders_user',
        columns: ['userId'],
        refTable: 'users',
        refColumns: ['id'],
        validated: true,
      },
    ],
    uniqueIndexes: [
      {
        table: 'users',
        index: 'UQ_users_email',
        keyColumns: ['email'],
        expression: null,
        predicate: null,
        nullsNotDistinct: false,
      },
    ],
    checkConstraints: [
      {
        table: 'products',
        constraint: 'CK_products_price',
        definition: 'CHECK ((price >= 0))',
        validated: true,
      },
    ],
    rlsPosture: ['users|enabled=true|forced=false'],
    classification: {
      preserve: RESTORE_PRESERVE_TABLES,
      optional: RESTORE_OPTIONAL_TABLES,
      clear: RESTORE_CLEAR_TABLES,
      excluded: EXCLUDED_TABLES,
    },
  };
  const fp = (e: RestoreFingerprintExtras) =>
    restoreSchemaFingerprint(cols, e);

  it('is deterministic and order-insensitive', () => {
    expect(fp(base)).toBe(fp({ ...base }));
    expect(
      fp({
        ...base,
        rlsPosture: ['b|enabled=true|forced=false', ...base.rlsPosture!],
      }),
    ).toBe(
      fp({
        ...base,
        rlsPosture: [...base.rlsPosture!, 'b|enabled=true|forced=false'],
      }),
    );
  });
  it('FK validated-ness / target drift invalidates', () => {
    const drift = {
      ...base,
      foreignKeys: [{ ...base.foreignKeys![0], validated: false }],
    };
    expect(fp(drift)).not.toBe(fp(base));
    const added = {
      ...base,
      foreignKeys: [
        ...base.foreignKeys!,
        {
          table: 'orders',
          constraint: 'FK_orders_coupon',
          columns: ['couponId'],
          refTable: 'coupons',
          refColumns: ['id'],
          validated: false,
        },
      ],
    };
    expect(fp(added)).not.toBe(fp(base));
  });
  it('unique predicate / CHECK validated-ness drift invalidates', () => {
    expect(
      fp({
        ...base,
        uniqueIndexes: [
          { ...base.uniqueIndexes![0], predicate: 'email IS NOT NULL' },
        ],
      }),
    ).not.toBe(fp(base));
    expect(
      fp({
        ...base,
        checkConstraints: [{ ...base.checkConstraints![0], validated: false }],
      }),
    ).not.toBe(fp(base));
  });
  it('RLS posture and classification drift invalidate', () => {
    expect(
      fp({ ...base, rlsPosture: ['users|enabled=false|forced=false'] }),
    ).not.toBe(fp(base));
    expect(
      fp({
        ...base,
        rlsPosture: [
          ...base.rlsPosture!,
          'users|grant=PUBLIC:SELECT',
        ],
      }),
    ).not.toBe(fp(base));
    expect(
      fp({
        ...base,
        classification: {
          ...base.classification!,
          optional: [...base.classification!.optional, 'new_table'],
        },
      }),
    ).not.toBe(fp(base));
  });
  it('preview + previewState both load the full extras set', () => {
    const restore = src('backup/backup-restore.ts');
    expect(restore).toContain('await this.fingerprintExtras({');
    expect(restore).toContain('await this.fingerprintExtras(),');
    expect(restore).toContain('currentRlsPosture');
    expect(restore).toContain('pg_policy');
    expect(restore).toContain('aclexplode');
  });
});

describe('adv8 P1-2/P2-1 B2 deletion safe by default', () => {
  const on = { offsiteEnabled: true, configErrors: 0, deleteEnabled: true };
  it('automatic paths never delete offsite, even when enabled', () => {
    for (const reason of ['retention', 'retention-tiered', 'quota-emergency-prune']) {
      expect(offsiteDeleteDecision(reason, on)).toEqual({
        allowed: false,
        status: 'offsite-delete-skipped-automatic-pending-approval',
      });
    }
  });
  it('manual delete is off until explicit owner flag', () => {
    expect(
      offsiteDeleteDecision('manual', { ...on, deleteEnabled: false }),
    ).toEqual({
      allowed: false,
      status: 'offsite-delete-disabled-pending-approval',
    });
    expect(offsiteDeleteDecision('manual', on).allowed).toBe(true);
    expect(
      offsiteDeleteDecision('manual', { ...on, offsiteEnabled: false })
        .status,
    ).toBe('offsite-disabled');
    expect(
      offsiteDeleteDecision('manual', { ...on, configErrors: 1 }).status,
    ).toBe('offsite-config-invalid');
  });
  it('config defaults deleteEnabled=false and status names approval state', () => {
    const cfg = parseBackupAutomationConfig({} as NodeJS.ProcessEnv);
    expect(cfg.offsite.deleteEnabled).toBe(false);
    const status = backupAutomationStatus({} as NodeJS.ProcessEnv);
    expect(status.offsiteDeleteEnabled).toBe(false);
    expect(status.offsiteDeleteApproval).toBe(
      'pending-hassan-ahmed-approval-default-off',
    );
  });
  it('delete path HEAD-verifies and counts only proven deletions', () => {
    const service = src('backup/backup.service.ts');
    expect(service).toContain('headObjectExists');
    expect(service).toContain('deleted-partially-absent');
    expect(service).toContain('delete-partial');
    expect(service).toContain('backup.offsite_delete_skipped');
    // Retention sweep needs BOTH flags (no back door).
    expect(service).toContain(
      'cfg.offsite.retentionEnabled && cfg.offsite.deleteEnabled',
    );
    const uploader = src('backup/offsite-upload.ts');
    expect(uploader).toContain('headObjectExists');
    expect(uploader).toContain('head-http-404');
  });
  it('frontend surfaces the offsite outcome to the owner', () => {
    const html = read(path.join(BACKEND, '..', 'frontend', 'index.html'));
    expect(html).toContain('r.offsiteDelete');
    expect(html).toContain('النسخة الخارجية (B2) ما اتمسحتش');
  });
});

describe('adv8 P2-3 legacy RLS: per-table in-file gate + early sweep', () => {
  // Tables created without RLS in their (immutable, applied)
  // chain file. Pinned exactly: any NEW uncovered table fails
  // here until it gains in-file RLS. fresh-schema-convergence
  // (81 tables) and archive-estate-listing-fee (3) DO cover
  // their tables via in-file DO-loop arrays — the adv8 audit's
  // literal grep undercounted them; this gate checks per table.
  const LEGACY_UNCOVERED: Record<string, string[]> = {
    'r2-forms-coupons.sql': ['coupons'],
    'r35-receipt-partial-unique-index.sql': [
      'bookings_r35_backup_20261202',
      'orders_r35_backup_20261202',
      'payment_receipts_r35_backup_20261202',
    ],
    // Validation scratch TEMP table, never an app table.
    'orphan-scan.sql': ['dbh_orphan_scan'],
  };
  const walk = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) return walk(full);
      return e.name.endsWith('.sql') ? [full] : [];
    });

  it('every migration-created table has in-file RLS except pinned legacy', () => {
    const uncovered: Record<string, string[]> = {};
    for (const f of walk(path.join(BACKEND, 'migrations'))) {
      const sql = read(f);
      const tables = [
        ...sql.matchAll(
          /CREATE\s+(?:UNLOGGED\s+|TEMP(?:ORARY)?\s+|GLOBAL\s+TEMP(?:ORARY)?\s+)?TABLE\s+(?:IF NOT EXISTS\s+)?(?:public\.)?"?([a-z0-9_]+)"?(?=\s*\(|\s+AS\b|\s+PARTITION\b|\s*;)/gi,
        ),
      ].map((m) => m[1].toLowerCase());
      if (!tables.length) continue;
      const hasRls = /ENABLE ROW LEVEL SECURITY/i.test(sql);
      const missing = tables.filter(
        (t) =>
          !(
            hasRls &&
            (sql.includes(`'${t}'`) ||
              sql.includes(`"${t}"`) ||
              new RegExp(
                `ALTER TABLE (?:IF EXISTS )?(?:public\\.)?"?${t}"?[^;]*ENABLE ROW LEVEL`,
                'i',
              ).test(sql))
          ),
      );
      if (missing.length)
        uncovered[path.basename(f)] = [...new Set(missing)].sort();
    }
    expect(uncovered).toEqual(LEGACY_UNCOVERED);
  });

  it('early sweep sits right after archive in run-all + verify-chain + README', () => {
    for (const f of ['run-all.sh', 'verify-chain.sh']) {
      const sh = read(path.join(BACKEND, 'migrations', f));
      const archive = sh.indexOf('archive-estate-listing-fee.sql');
      const sweep = sh.indexOf('rls-legacy-early-sweep-20261222.sql');
      const cars = sh.indexOf('cars-subtypes.sql');
      expect(archive).toBeGreaterThan(-1);
      expect(sweep).toBeGreaterThan(archive);
      expect(cars).toBeGreaterThan(sweep);
    }
    const readme = read(path.join(BACKEND, 'migrations', 'README.md'));
    expect(readme).toContain('rls-legacy-early-sweep-20261222.sql');
    const sweepSql = read(
      path.join(
        BACKEND,
        'migrations',
        'rls-legacy-early-sweep-20261222.sql',
      ),
    );
    expect(sweepSql).toContain('ENABLE ROW LEVEL SECURITY');
    expect(sweepSql).toContain('pg_tables');
  });
});

describe('adv8 P1-1 body-dtos union-strictest coexistence', () => {
  it('both branches DTOs present once, strictest confirm kept', () => {
    const dtos = src('body-dtos.ts');
    for (const cls of [
      'AiImageApproveBodyDto',
      'CleanupOrphansBodyDto',
      'TranslationRetryBodyDto',
      'TranslationEditBodyDto',
      'FingerprintBodyDto',
    ]) {
      expect(dtos.match(new RegExp(`class ${cls}\\b`, 'g'))).toHaveLength(1);
    }
    // Semantic2/backup7 side was stricter on confirm
    // (@IsString @MaxLength(128)) than verifychain (@Allow).
    expect(dtos).toContain(
      '@IsOptional() @IsString() @MaxLength(128) confirm?: string;',
    );
  });
});
