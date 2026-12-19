// زر استعادة المالك (أحمد 2026-12-19) — فحوص نقية لحارس الهوية
// والتوافق وحماية قفل المالك وبصمات البيان، بلا قاعدة حقيقية.
// التنفيذ الفعلي على PG حقيقي في اختبار التكامل المحلي الموثق
// بتقرير الفرع (معاملة واحدة + تراجع عند اختلاف البصمة).
import {
  OwnerRestoreService,
  RESTORE_CLEAR_TABLES,
  RESTORE_PRESERVE_TABLES,
  restoreCompatibilityProblems,
  restoreDenormalize,
  restoreManifestProblems,
  restoreOwnerLockoutProblem,
  restoreReplaceTables,
  restoreTableSha,
  type RestoreDoc,
} from './backup-restore';
import type { DataSource } from 'typeorm';
import type { BackupService } from './backup.service';

const OWNER_ID = '11111111-1111-4111-8111-111111111111';

function makeDoc(): RestoreDoc {
  const users = [
    {
      id: OWNER_ID,
      email: 'ahmed99220022@gmail.com',
      role: 'admin',
      fullName: 'Ahmed',
    },
    {
      id: '22222222-2222-4222-8222-222222222222',
      email: 'customer@example.com',
      role: 'customer',
      fullName: 'Customer',
    },
  ];
  const orders = [{ id: 'o1', total: '100.00' }];
  const audit = [{ id: 'a1', action: 'x' }];
  const tables = [
    {
      name: 'users',
      columns: [
        { name: 'id', type: 'uuid' },
        { name: 'email', type: 'character varying' },
        { name: 'role', type: 'character varying' },
        { name: 'fullName', type: 'character varying' },
      ],
      primary_key: ['id'],
      row_count: users.length,
      content_sha256: restoreTableSha(users),
    },
    {
      name: 'orders',
      columns: [
        { name: 'id', type: 'character varying' },
        { name: 'total', type: 'numeric' },
      ],
      primary_key: ['id'],
      row_count: orders.length,
      content_sha256: restoreTableSha(orders),
    },
    {
      name: 'audit_log',
      columns: [
        { name: 'id', type: 'character varying' },
        { name: 'action', type: 'character varying' },
      ],
      primary_key: ['id'],
      row_count: audit.length,
      content_sha256: restoreTableSha(audit),
    },
  ];
  return {
    format: 'diarb-negm-backup',
    format_version: 1,
    manifest: {
      tables,
      tables_count: tables.length,
      rows_total: users.length + orders.length + audit.length,
      sequences: [],
      external_media: { storage_refs_distinct: 0 },
    },
    tables: { users, orders, audit_log: audit },
  };
}

describe('owner restore pure guards', () => {
  it('preserves backup storage, audit, migrations and session tables', () => {
    expect(RESTORE_PRESERVE_TABLES).toEqual(
      expect.arrayContaining([
        'platform_backups',
        'platform_backup_chunks',
        'audit_log',
        'schema_migrations',
        'auth_sessions',
        'auth_refresh_tokens',
      ]),
    );
    expect(RESTORE_CLEAR_TABLES).toContain('auth_sessions');
    expect(restoreReplaceTables(makeDoc()).map((t) => t.name)).toEqual([
      'users',
      'orders',
    ]);
  });

  it('manifest problems catch count and fingerprint-shape tampering', () => {
    const doc = makeDoc();
    expect(restoreManifestProblems(doc)).toEqual([]);
    doc.manifest.rows_total = 999;
    expect(restoreManifestProblems(doc).join(' ')).toMatch(/rows_total/);
    const doc2 = makeDoc();
    doc2.manifest.tables[0].content_sha256 = 'zz';
    expect(restoreManifestProblems(doc2).join(' ')).toMatch(/content_sha256/);
  });

  it('table sha changes when a row changes', () => {
    const doc = makeDoc();
    const before = restoreTableSha(doc.tables.users);
    doc.tables.users[1].fullName = 'Changed';
    expect(restoreTableSha(doc.tables.users)).not.toBe(before);
  });

  it('compatibility refuses schema drift in either direction', () => {
    const doc = makeDoc();
    const current = new Map(
      doc.manifest.tables.map((t) => [t.name, t.columns]),
    );
    current.set('platform_backups', [{ name: 'id', type: 'uuid' }]);
    expect(restoreCompatibilityProblems(doc, current)).toEqual([]);

    const drifted = new Map(current);
    drifted.set('orders', [
      { name: 'id', type: 'character varying' },
      { name: 'total', type: 'double precision' },
    ]);
    expect(restoreCompatibilityProblems(doc, drifted).join(' ')).toMatch(
      /orders columns differ/,
    );

    const extra = new Map(current);
    extra.set('new_table', [{ name: 'id', type: 'uuid' }]);
    expect(restoreCompatibilityProblems(doc, extra).join(' ')).toMatch(
      /new_table in current schema but not in backup/,
    );
  });

  it('owner lockout guard requires Ahmed himself admin in the backup', () => {
    const doc = makeDoc();
    expect(
      restoreOwnerLockoutProblem(doc, OWNER_ID, 'ahmed99220022@gmail.com'),
    ).toBeNull();
    expect(
      restoreOwnerLockoutProblem(
        doc,
        '99999999-9999-4999-8999-999999999999',
        'ahmed99220022@gmail.com',
      ),
    ).toMatch(/missing/);
    doc.tables.users[0].role = 'customer';
    expect(
      restoreOwnerLockoutProblem(doc, OWNER_ID, 'ahmed99220022@gmail.com'),
    ).toMatch(/not admin/);
  });

  it('denormalize mirrors the operator tool (jsonb, bytea, arrays)', () => {
    expect(
      restoreDenormalize({ __bytea_b64: 'aGk=' }, { name: 'd', type: 'jsonb' }),
    ).toBe('{"__bytea_b64":"aGk="}');
    const buf = restoreDenormalize(
      { __bytea_b64: Buffer.from('hi').toString('base64') },
      { name: 'd', type: 'bytea' },
    ) as Buffer;
    expect(buf.toString()).toBe('hi');
    expect(
      restoreDenormalize(['a', 'b'], { name: 't', type: 'text[]' }),
    ).toEqual(['a', 'b']);
    expect(restoreDenormalize(null, { name: 't', type: 'text' })).toBeNull();
  });

  it('assertOwner refuses another admin and a granted employee', async () => {
    const denied: string[] = [];
    const backups = {
      auditAccessDenied: jest.fn(() => {
        denied.push('denied');
        return Promise.resolve();
      }),
    } as unknown as BackupService;
    const mkDs = (dbUser: Record<string, unknown> | null) =>
      ({
        query: () => Promise.resolve(dbUser ? [dbUser] : []),
      }) as unknown as DataSource;

    const otherAdmin = new OwnerRestoreService(
      mkDs({
        id: 'x',
        role: 'admin',
        email: 'other@example.com',
        fullName: 'Other',
      }),
      backups,
    );
    await expect(otherAdmin.assertOwner({ id: 'x' } as never)).rejects.toThrow(
      'الاستعادة لمالك المنصة بس',
    );

    const employee = new OwnerRestoreService(
      mkDs({
        id: 'y',
        role: 'customer',
        email: 'ahmed99220022@gmail.com',
        fullName: 'Emp',
      }),
      backups,
    );
    await expect(employee.assertOwner({ id: 'y' } as never)).rejects.toThrow(
      'الاستعادة لمالك المنصة بس',
    );

    const owner = new OwnerRestoreService(
      mkDs({
        id: OWNER_ID,
        role: 'admin',
        email: 'ahmed99220022@gmail.com',
        fullName: 'Ahmed',
      }),
      backups,
    );
    await expect(
      owner.assertOwner({ id: OWNER_ID } as never),
    ).resolves.toMatchObject({ id: OWNER_ID, role: 'owner' });
    expect(denied.length).toBe(2);
  });
});
