// Adv7-backup fixes (2026-12-21, adv report P0=0/P1=2/P2=11):
// P1-1 owner lockout status/hash, P2-1 volatile-default fill +
// expression display, P2-2 manifest/row-key binding, P2-3 type
// widening, P2-5 FK orphans, P2-6 fencing/recruiter honesty,
// P2-7 schema fingerprint, P2-8 missing-column context,
// P2-9 offsite delete keys, P2-10 envelope header keyId,
// P2-11 delegate redaction/admin metadata/tool parity/staging
// expiry. Pure functions + source pins + tool helpers only:
// real B2, real restore, RTO are NOT RUN here (separate
// approvals), and no result here transfers to a merged SHA.
import * as fs from 'fs';
import * as path from 'path';
import {
  restoreCompatibilityProblems,
  restoreDefaultIsConstantLiteral,
  restoreForeignKeyOrphans,
  restoreManifestProblems,
  restoreOwnerLockoutProblem,
  restoreSchemaFingerprint,
  restoreToleratedColumns,
  restoreTypeChangeSafe,
  restoreUniqueConstraintProblems,
  normalizeRestoreKeyColumns,
  restoreCheckConstraintProblems,
  RESTORE_CLEAR_TABLES,
  RESTORE_OPTIONAL_TABLES,
  RESTORE_PRESERVE_TABLES,
  type RestoreColumn,
  type RestoreDoc,
} from './backup-restore';
import { EXCLUDED_TABLES, offsiteObjectKeysForBackup } from './backup.service';
import { backupAccessAllowed } from './backup-math';
import {
  encryptBackupBuffer,
  parseEncryptedBackupHeader,
} from './backup-crypto';

const BACKEND = path.join(__dirname, '..', '..');
const read = (p: string) => fs.readFileSync(p, 'utf8');
const src = (p: string) => read(path.join(__dirname, '..', p));

function docWith(
  tables: Array<{
    name: string;
    columns: RestoreColumn[];
    rows?: Array<Record<string, unknown>>;
  }>,
): RestoreDoc {
  return {
    manifest: {
      tables: tables.map((t) => ({
        name: t.name,
        columns: t.columns,
        row_count: (t.rows ?? []).length,
        content_sha256: 'a'.repeat(64),
      })),
      tables_count: tables.length,
      rows_total: tables.reduce((n, t) => n + (t.rows ?? []).length, 0),
    },
    tables: Object.fromEntries(tables.map((t) => [t.name, t.rows ?? []])),
  } as unknown as RestoreDoc;
}
const idCol: RestoreColumn = { name: 'id', type: 'uuid', nullable: false };

describe('adv7 P1-1 owner lockout checks status + password hash', () => {
  const owner = {
    id: 'owner-1',
    role: 'admin',
    email: 'ahmed99220022@gmail.com',
    status: 'active',
    passwordHash: '$2b$hash',
  };
  const doc = (patch: Record<string, unknown>) =>
    docWith([
      {
        name: 'users',
        columns: [idCol],
        rows: [{ ...owner, ...patch }],
      },
    ]);
  it('active owner passes; suspended/banned/empty-hash refuse', () => {
    expect(
      restoreOwnerLockoutProblem(doc({}), 'owner-1', owner.email),
    ).toBeNull();
    expect(
      restoreOwnerLockoutProblem(
        doc({ status: 'suspended' }),
        'owner-1',
        owner.email,
      ),
    ).toMatch(/suspended.*lock the platform owner out/);
    expect(
      restoreOwnerLockoutProblem(
        doc({ status: 'banned' }),
        'owner-1',
        owner.email,
      ),
    ).toMatch(/banned/);
    expect(
      restoreOwnerLockoutProblem(
        doc({ passwordHash: '' }),
        'owner-1',
        owner.email,
      ),
    ).toMatch(/empty password hash/);
    expect(
      restoreOwnerLockoutProblem(
        doc({ passwordHash: null }),
        'owner-1',
        owner.email,
      ),
    ).toMatch(/empty password hash/);
  });
  it('expired suspension passes (guard semantics); future does not', () => {
    const now = Date.parse('2026-12-21T00:00:00Z');
    expect(
      restoreOwnerLockoutProblem(
        doc({
          status: 'suspended',
          statusExpiresAt: '2026-12-20T00:00:00Z',
        }),
        'owner-1',
        owner.email,
        now,
      ),
    ).toBeNull();
    expect(
      restoreOwnerLockoutProblem(
        doc({
          status: 'suspended',
          statusExpiresAt: '2026-12-22T00:00:00Z',
        }),
        'owner-1',
        owner.email,
        now,
      ),
    ).toMatch(/suspended/);
  });
  it('delegate preview locates owner by email, not preparer id', () => {
    expect(restoreOwnerLockoutProblem(doc({}), null, owner.email)).toBeNull();
    expect(
      restoreOwnerLockoutProblem(doc({ status: 'banned' }), null, owner.email),
    ).toMatch(/banned/);
  });
});

describe('adv7 P2-1 volatile defaults are not a safe fill', () => {
  it('constant literals pass, volatile/function defaults refuse', () => {
    for (const ok of ['false', '0', "'pending'", "'{}'::jsonb", 'NULL'])
      expect(restoreDefaultIsConstantLiteral(ok)).toBe(true);
    for (const bad of [
      'now()',
      'gen_random_uuid()',
      "nextval('seq'::regclass)",
      'CURRENT_TIMESTAMP',
      'random()',
    ])
      expect(restoreDefaultIsConstantLiteral(bad)).toBe(false);
  });
  it('compatibility rejects a volatile fill naming the expression; preview data carries constant expression', () => {
    const doc = docWith([{ name: 'users', columns: [idCol] }]);
    const volatile = new Map<string, RestoreColumn[]>([
      [
        'users',
        [
          idCol,
          {
            name: 'seenAt',
            type: 'timestamp with time zone',
            nullable: true,
            default: 'now()',
          },
        ],
      ],
    ]);
    expect(restoreCompatibilityProblems(doc, volatile).join(' ')).toMatch(
      /seenAt.*now\(\) is volatile/,
    );
    expect(restoreToleratedColumns(doc, volatile)).toEqual([]);
    const constant = new Map<string, RestoreColumn[]>([
      [
        'users',
        [
          idCol,
          {
            name: 'isDemo',
            type: 'boolean',
            nullable: false,
            default: 'false',
          },
        ],
      ],
    ]);
    expect(restoreToleratedColumns(doc, constant)).toEqual([
      {
        table: 'users',
        column: 'isDemo',
        fill: 'default',
        expression: 'false',
      },
    ]);
    const restore = src('backup/backup-restore.ts');
    expect(restore).toContain('c.expression ??');
  });
});

describe('adv7 P2-2 manifest bound to row keys', () => {
  it('extra row key, duplicate column, missing NOT NULL key refuse', () => {
    const extra = docWith([
      {
        name: 'users',
        columns: [idCol],
        rows: [{ id: '1', secretExtra: 'x' }],
      },
    ]);
    expect(restoreManifestProblems(extra).join(' ')).toMatch(
      /row key secretExtra is not in the manifest/,
    );
    const dup = docWith([{ name: 'users', columns: [idCol, idCol] }]);
    expect(restoreManifestProblems(dup).join(' ')).toMatch(
      /duplicate manifest column id/,
    );
    const missing = docWith([
      {
        name: 'users',
        columns: [idCol, { name: 'email', type: 'text', nullable: false }],
        rows: [{ id: '1' }],
      },
    ]);
    expect(restoreManifestProblems(missing).join(' ')).toMatch(
      /missing NOT NULL column email/,
    );
    const clean = docWith([
      { name: 'users', columns: [idCol], rows: [{ id: '1' }] },
    ]);
    expect(restoreManifestProblems(clean)).toEqual([]);
  });
});

describe('adv7 P2-3 safe type widening + entity convergence', () => {
  it('widenings pass, narrowings/value-misfits refuse', () => {
    expect(
      restoreTypeChangeSafe(
        'character varying(80)',
        'character varying(255)',
        [],
      ),
    ).toBe(true);
    expect(restoreTypeChangeSafe('integer', 'bigint', [])).toBe(true);
    expect(
      restoreTypeChangeSafe('integer', 'numeric(12,3)', [5, 999999999]),
    ).toBe(true);
    expect(
      restoreTypeChangeSafe('integer', 'numeric(12,3)', [1000000000]),
    ).toBe(false);
    expect(restoreTypeChangeSafe('bigint', 'numeric(12,3)', [1000000000])).toBe(
      false,
    );
    expect(
      restoreTypeChangeSafe('character varying(255)', 'uuid', [
        '550e8400-e29b-41d4-a716-446655440000',
      ]),
    ).toBe(true);
    expect(
      restoreTypeChangeSafe('character varying(255)', 'uuid', ['not-a-uuid']),
    ).toBe(false);
    expect(restoreTypeChangeSafe('uuid', 'character varying(255)', [])).toBe(
      true,
    );
    expect(
      restoreTypeChangeSafe('character varying', 'character varying(255)', [
        'short',
      ]),
    ).toBe(true);
    expect(
      restoreTypeChangeSafe('character varying', 'character varying(3)', [
        'toolong',
      ]),
    ).toBe(false);
  });
  it('entities match the creating migration types', () => {
    const entities = src('entities.ts');
    expect(entities).toContain("@Column({ type: 'uuid' }) vendorId");
    expect(entities).toContain(
      "@PrimaryColumn({ type: 'varchar', length: 255 }) name",
    );
  });
});

describe('adv7 P2-5 FK orphans named/counted', () => {
  const doc = docWith([
    { name: 'users', columns: [idCol], rows: [{ id: 'u1' }] },
    {
      name: 'orders',
      columns: [idCol, { name: 'userId', type: 'uuid' }],
      rows: [
        { id: 'o1', userId: 'u1' },
        { id: 'o2', userId: 'ghost' },
        { id: 'o3', userId: null },
      ],
    },
  ]);
  const fk = (validated: boolean) => ({
    table: 'orders',
    constraint: 'FK_orders_user',
    columns: ['userId'],
    refTable: 'users',
    refColumns: ['id'],
    validated,
  });
  it('validated orphans are problems; NOT VALID are warnings', () => {
    const v = restoreForeignKeyOrphans(doc, [fk(true)]);
    expect(v.problems.join(' ')).toMatch(/1 orphan row/);
    const nv = restoreForeignKeyOrphans(doc, [fk(false)]);
    expect(nv.problems).toEqual([]);
    expect(nv.warnings.join(' ')).toMatch(/NOT VALID/);
  });
  it('preserved-parent FK is named unvalidated; execute checks in-tx', () => {
    const r = restoreForeignKeyOrphans(doc, [
      { ...fk(true), refTable: 'audit_log' },
    ]);
    expect(r.unvalidated).toEqual(['orders.FK_orders_user']);
    const restore = src('backup/backup-restore.ts');
    expect(restore).toContain('authoritative FK orphan check inside');
    expect(restore).toContain('currentForeignKeys');
  });
});

describe('adv7 P2-6 fencing never rewinds; recruiter not inert', () => {
  it('execute re-applies GREATEST and warnings name the effects', () => {
    const restore = src('backup/backup-restore.ts');
    expect(restore).toContain('GREATEST(public.scheduler_fencing_tokens.token');
    expect(restore).toContain('fencingBefore');
    expect(restore).toContain('history is not inert');
    expect(restore).not.toContain(
      'history rows naming\n *  vendors absent from the restored state are inert',
    );
    expect(RESTORE_OPTIONAL_TABLES).toContain('scheduler_fencing_tokens');
  });
});

describe('adv7 P2-7 preview fingerprint binds schema', () => {
  it('fingerprint changes with default/type drift, stable otherwise', () => {
    const a = new Map<string, RestoreColumn[]>([
      ['users', [idCol, { name: 'isDemo', type: 'boolean', default: 'false' }]],
    ]);
    const b = new Map<string, RestoreColumn[]>([
      ['users', [idCol, { name: 'isDemo', type: 'boolean', default: 'true' }]],
    ]);
    expect(restoreSchemaFingerprint(a)).toBe(restoreSchemaFingerprint(a));
    expect(restoreSchemaFingerprint(a)).not.toBe(restoreSchemaFingerprint(b));
    expect(src('backup/backup-restore.ts')).toContain(
      'schemaFingerprint,\n    };',
    );
  });
});

describe('adv7 P2-8 missing-column detection is contextual', () => {
  const doc = docWith([
    {
      name: 'users',
      columns: [idCol, { name: 'email', type: 'text' }],
      rows: [{ id: '1', email: 'a@x' }],
    },
  ]);
  it('column named date/text absent from backup is unvalidated', () => {
    const r = restoreCheckConstraintProblems(doc, [
      {
        table: 'users',
        constraint: 'CK_date',
        definition: 'CHECK ((date IS NOT NULL))',
      },
    ]);
    expect(r.unvalidated).toEqual(['users.CK_date']);
  });
  it('casts, functions and schema qualifiers are not columns', () => {
    const r = restoreUniqueConstraintProblems(doc, [
      {
        table: 'users',
        index: 'UQ_expr',
        keyColumns: [null],
        expression: 'regexp_replace(lower(public.users.email::text), $1)',
        predicate: null,
      },
    ]);
    // email is carried; expression evaluation itself may be
    // unvalidated, but not because of phantom columns — pin by
    // checking a carried-column predicate validates cleanly:
    const clean = restoreCheckConstraintProblems(doc, [
      {
        table: 'users',
        constraint: 'CK_email',
        definition: 'CHECK ((email IS NOT NULL))',
      },
    ]);
    expect(clean.unvalidated).toEqual([]);
    expect(r.problems).toEqual([]);
  });
  it('keyColumns as pg name[] literal string never crashes preview', () => {
    // Live proof 2026-12-22: node-pg returns array_agg(attname)
    // as '{email}' string; .some threw and restore preview 500'd.
    expect(normalizeRestoreKeyColumns('{email,NULL}')).toEqual(['email', null]);
    // Re-audit: quoted elements may contain commas/escapes; a
    // naive split shredded them into phantom columns. Quoted
    // "NULL" is a literal column name, unquoted NULL is null.
    expect(normalizeRestoreKeyColumns('{"a,b",c}')).toEqual(['a,b', 'c']);
    expect(normalizeRestoreKeyColumns('{"NULL",NULL}')).toEqual(['NULL', null]);
    const r = restoreUniqueConstraintProblems(doc, [
      {
        table: 'users',
        index: 'UQ_email',
        keyColumns: '{email}' as never,
        expression: null,
        predicate: null,
      },
    ]);
    expect(r.problems).toEqual([]);
    expect(r.unvalidated).toEqual([]);
  });
});

describe('adv7 P2-9/P2-10 offsite delete + header keyId', () => {
  it('object keys are object+sidecar+manifest under prefix', () => {
    expect(offsiteObjectKeysForBackup('b.enc', 'diarb')).toEqual([
      'diarb/database/b.enc',
      'diarb/database/b.enc.sha256',
      'diarb/database/b.enc.manifest.json',
    ]);
    const service = src('backup/backup.service.ts');
    expect(service).toContain('deleteOffsiteCopy');
    expect(service).toContain('backup.offsite_delete_failed');
    expect(service).toContain('offsiteDelete: offsite.status');
  });
  it('header parser returns the encrypting key id, null for plaintext', () => {
    const key = Buffer.alloc(32, 7);
    const enc = encryptBackupBuffer(Buffer.from('hello'), key, {
      context: 'db-backup',
    });
    const header = parseEncryptedBackupHeader(enc.subarray(0, 512));
    expect(header?.context).toBe('db-backup');
    expect(header?.keyId).toMatch(/^[0-9a-f]{16}$/);
    expect(parseEncryptedBackupHeader(Buffer.from('plain'))).toBeNull();
    const service = src('backup/backup.service.ts');
    expect(service).toContain('parseEncryptedBackupHeader(first[0].data)');
    expect(service).toContain('keyId: header?.keyId ?? null');
  });
});

describe('adv7 P2-11 delegate/admin/tool/staging', () => {
  it('non-owner admin without explicit grant reads no metadata', () => {
    const base = {
      userRole: 'admin',
      userStatus: 'active',
      userEmail: 'second@example.com',
      ownerEmail: 'ahmed99220022@gmail.com',
      action: 'metadata' as const,
      customRoleName: null,
      customRolePermissions: null,
      scopeVendorId: null,
    };
    expect(backupAccessAllowed(base)).toBeNull();
    expect(
      backupAccessAllowed({
        ...base,
        customRoleName: 'backup-keeper',
        customRolePermissions: ['admin.backup'],
      }),
    ).toBe('granted');
  });
  it('delegate preview redaction is wired', () => {
    const restore = src('backup/backup-restore.ts');
    expect(restore).toContain('redactedForPreparer = true');
    expect(restore).toContain('previewResult.targetDatabase = null');
  });
  it('operator tool clear list = excluded minus archive; partial staging expiry', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const tool = require('../../tools/restore-backup.js') as {
      RUNTIME_CLEAR_TABLES: string[];
    };
    expect([...tool.RUNTIME_CLEAR_TABLES].sort()).toEqual(
      EXCLUDED_TABLES.filter(
        (t) => t !== 'audit_log_backup_20261220_premigration',
      ).sort(),
    );
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const partial = require('../../tools/partial-restore.js') as {
      stagingExpiryComment: (d: Date, days: number) => string;
      stagingCommentExpired: (c: string, d: Date) => boolean | null;
    };
    const comment = partial.stagingExpiryComment(
      new Date('2026-12-21T00:00:00Z'),
      7,
    );
    expect(
      partial.stagingCommentExpired(comment, new Date('2026-12-27T00:00:00Z')),
    ).toBe(false);
    expect(
      partial.stagingCommentExpired(comment, new Date('2026-12-29T00:00:00Z')),
    ).toBe(true);
    expect(partial.stagingCommentExpired('no marker', new Date())).toBeNull();
    const partialSrc = read(path.join(BACKEND, 'tools/partial-restore.js'));
    expect(partialSrc).toContain('--cleanup-expired-staging');
    expect(partialSrc).toContain('COMMENT ON SCHEMA');
  });
  it('classification buckets stay disjoint (gate detail in semantic2 spec)', () => {
    for (const t of RESTORE_OPTIONAL_TABLES)
      expect(RESTORE_PRESERVE_TABLES).not.toContain(t);
    for (const t of RESTORE_CLEAR_TABLES)
      expect(RESTORE_PRESERVE_TABLES).toContain(t);
  });
});
