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
  restoreExternalMediaPreview,
  reconcileExternalMediaReadOnly,
  storageReconcileWarnings,
  restoreReplaceTables,
  restoreTableSha,
  type RestoreDoc,
} from './backup-restore';
import type { DataSource } from 'typeorm';
import type { BackupService } from './backup.service';
import { AuditUnavailableError } from '../audit-sensitive';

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
      external_media: {
        storage_refs_total: 0,
        storage_refs_distinct: 0,
        by_bucket: {},
        // sha256 of empty string = paths list of zero refs
        paths_sha256:
          'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
        data_url_images: 0,
        note: '',
      },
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
        'audit_chain_head',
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
    // Archive created after this backup must not lock its restore.
    current.set('audit_log_backup_20261220_premigration', [
      { name: 'id', type: 'uuid' },
    ]);
    expect(restoreCompatibilityProblems(doc, current)).toEqual([]);
    expect(RESTORE_PRESERVE_TABLES).toContain(
      'audit_log_backup_20261220_premigration',
    );

    const drifted = new Map(current);
    drifted.set('orders', [
      { name: 'id', type: 'character varying' },
      { name: 'total', type: 'double precision' },
    ]);
    expect(restoreCompatibilityProblems(doc, drifted).join(' ')).toMatch(
      /orders column total type numeric in backup != double precision/,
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

  // أدلة حسن 2026-12-19: التزامن + ملفات التخزين الخارجي.
  function ownerService(backups: Record<string, unknown>) {
    const ds = {
      query: (sql: string) =>
        Promise.resolve(
          sql.includes('FROM users')
            ? [
                {
                  id: OWNER_ID,
                  role: 'admin',
                  email: 'ahmed99220022@gmail.com',
                  fullName: 'Ahmed',
                },
              ]
            : [{ n: '0' }],
        ),
      createQueryRunner: () => ({
        connect: () => Promise.resolve(),
        query: () => Promise.resolve([{ ok: true }]),
        release: () => Promise.resolve(),
      }),
    } as unknown as DataSource;
    return new OwnerRestoreService(ds, backups as unknown as BackupService);
  }

  it('concurrent execute: second is refused before loading the backup', async () => {
    let releaseLoad: (v: null) => void = () => undefined;
    const hanging = new Promise<null>((res) => {
      releaseLoad = res;
    });
    let getRowCalls = 0;
    const svc = ownerService({
      enabled: () => true,
      ensureSchema: () => Promise.resolve(),
      getRow: () => {
        getRowCalls++;
        return hanging;
      },
      auditAccessDenied: () => Promise.resolve(),
      audit: () => Promise.resolve(),
    });
    const first = svc.execute({ id: OWNER_ID } as never, 'b1', {
      confirmText: 'استعادة',
    });
    first.catch(() => undefined);
    // الأول حجز الاستعادة وعلّق في تحميل النسخة؛ التاني يترفض
    // فورًا من غير ما يلمس النسخة ولا يعمل نسخة حماية تانية.
    await new Promise((r) => setTimeout(r, 20));
    await expect(
      svc.execute({ id: OWNER_ID } as never, 'b1', {
        confirmText: 'استعادة',
      }),
    ).rejects.toThrow('فيه استعادة شغالة دلوقتي');
    expect(getRowCalls).toBe(1);
    releaseLoad(null);
    await expect(first).rejects.toThrow('مش جاهزة للاستعادة');
    // بعد انتهاء الأول الحجز اتحرر: محاولة جديدة توصل للتحميل.
    await expect(
      svc.execute({ id: OWNER_ID } as never, 'b1', {
        confirmText: 'استعادة',
      }),
    ).rejects.toThrow('مش جاهزة للاستعادة');
    expect(getRowCalls).toBe(2);
  });

  it('preview during a running restore is refused, not queued', async () => {
    const svc = ownerService({
      auditAccessDenied: () => Promise.resolve(),
    });
    (svc as unknown as { running: boolean }).running = true;
    await expect(svc.preview({ id: OWNER_ID } as never, 'b1')).rejects.toThrow(
      'المعاينة تستنى',
    );
  });

  it('preview always states the external-files boundary with counts', async () => {
    const svc = ownerService({
      auditAccessDenied: () => Promise.resolve(),
    });
    const doc = makeDoc();
    doc.manifest.external_media = {
      storage_refs_total: 5,
      storage_refs_distinct: 3,
      by_bucket: { photos: 2, 'photos-private': 1 },
      paths_sha256: 'a'.repeat(64),
      data_url_images: 1,
    };
    const row = {
      id: 'b1',
      kind: 'manual',
      fileName: 'x.enc',
      sizeBytes: '1234',
      sha256: 'b'.repeat(64),
      createdAt: new Date(),
      appCommit: 'abc',
    };
    const priv = svc as unknown as {
      loadVerifiedDoc: () => Promise<unknown>;
      currentSchema: () => Promise<unknown>;
    };
    priv.loadVerifiedDoc = () => Promise.resolve({ row, doc });
    priv.currentSchema = () =>
      Promise.resolve(
        new Map(doc.manifest.tables.map((t) => [t.name, t.columns])),
      );
    const pv = await svc.preview({ id: OWNER_ID } as never, 'b1');
    // Ported onto be1aa4d3: preview carries the evolved
    // externalMedia inventory + reconcile (declared counts here do
    // not match the synthetic rows, so reconcile says mismatch and
    // the warning states the count is unconfirmed — never silent).
    expect(pv.externalMedia).toMatchObject({
      known: true,
      refsDistinct: 3,
      refsTotal: 5,
      byBucket: { photos: 2, 'photos-private': 1 },
    });
    expect(pv.externalMediaRefs).toBe(3);
    expect((pv.warningsAr as string[]).join(' ')).toContain('مش مطابق لصفوفها');
    expect((pv.warningsEn as string[]).join(' ')).toContain(
      'does not match the backup rows',
    );

    // صفر مراجع: العدد صفر صريح في المعاينة، لا غياب ملتبس.
    doc.manifest.external_media = { storage_refs_distinct: 0 };
    const pv0 = await svc.preview({ id: OWNER_ID } as never, 'b1');
    expect(pv0.externalMediaRefs).toBe(0);
    expect(pv0.externalMedia).toMatchObject({ known: true, refsDistinct: 0 });
  });
});

describe('owner restore execute: mandatory audit binding (Hassan)', () => {
  const SECRET = 'super-secret-value-123';
  function harness(opts: {
    dbUser?: Record<string, unknown> | null;
    auditFails?: boolean;
    safetyFails?: boolean;
  }) {
    const auditWrites: string[] = [];
    const createSafetyBackup = jest.fn(() =>
      opts.safetyFails
        ? Promise.reject(new Error(`boom ${SECRET}`))
        : Promise.resolve({ id: 'safety-1' }),
    );
    const backups = {
      auditAccessDenied: jest.fn(() => Promise.resolve()),
      createSafetyBackup,
      exportExistingBackup: jest.fn(() => Promise.resolve(true)),
      getManifest: jest.fn(() =>
        Promise.resolve({ tables: makeDoc().manifest.tables }),
      ),
    } as unknown as BackupService;
    const dsQuery = (sql: string, params?: unknown[]) => {
        if (sql.includes('INSERT INTO audit_log')) {
          if (opts.auditFails)
            return Promise.reject(new Error('audit table gone'));
          auditWrites.push(JSON.stringify(params));
          return Promise.resolve([]);
        }
        if (sql.includes('FROM users'))
          return Promise.resolve(opts.dbUser ? [opts.dbUser] : []);
        if (sql.includes('platform_backups')) return Promise.resolve([]);
        if (
          sql.includes('action_idempotency_records') &&
          sql.includes('relrowsecurity')
        )
          return Promise.resolve([
            {
              rls: true,
              pk_cols: ['actor_id', 'action_id', 'idempotency_key'],
              idx: true,
              status_check: true,
            },
          ]);
        // Adv5-backup P1-3: phone_claims self-heal verification.
        if (sql.includes('phone_claims') && sql.includes('relrowsecurity'))
          return Promise.resolve([{ rls: true }]);
        if (
          sql.includes('action_idempotency_records') &&
          sql.includes('pg_attribute')
        )
          return Promise.resolve(
            [
              ['actor_id', 'text', true],
              ['action_id', 'text', true],
              ['idempotency_key', 'text', true],
              ['fingerprint', 'character(64)', true],
              ['status', 'text', true],
              ['result', 'jsonb', false],
              ['created_at', 'timestamp with time zone', true],
              ['updated_at', 'timestamp with time zone', true],
              ['expires_at', 'timestamp with time zone', true],
            ].map(([name, type, notnull]) => ({ name, type, notnull })),
          );
      return Promise.resolve([]);
    };
    const ds = {
      query: dsQuery,
      // Session execute lock (ported 2026-12-21): always free here.
      // ensure-lock runs ensures on the runner connection, so the
      // runner must answer the same verification queries as ds.
      createQueryRunner: () => ({
        connect: () => Promise.resolve(),
        query: (sql: string, params?: unknown[]) =>
          sql.includes('advisory_lock') ||
          sql.includes('advisory_unlock')
            ? Promise.resolve([{ ok: true }])
            : dsQuery(sql, params),
        release: () => Promise.resolve(),
      }),
    } as unknown as DataSource;
    const svc = new OwnerRestoreService(ds, backups);
    const doc = makeDoc();
    (svc as unknown as Record<string, unknown>).loadVerifiedDoc = () =>
      Promise.resolve({
        row: { id: 'bk-1', kind: 'manual', sha256: 'a'.repeat(64) },
        doc,
      });
    (svc as unknown as Record<string, unknown>).currentSchema = () =>
      Promise.resolve(
        new Map([
          ...doc.manifest.tables.map((t) => [t.name, t.columns] as const),
          ['platform_backups', [{ name: 'id', type: 'uuid' }]],
        ]),
      );
    (svc as unknown as Record<string, unknown>).restoreInTransaction = () =>
      Promise.resolve({ tablesRestored: 2, rowsRestored: 3 });
    return { svc, auditWrites, createManual: createSafetyBackup };
  }
  const owner = {
    id: OWNER_ID,
    role: 'admin',
    email: 'ahmed99220022@gmail.com',
    fullName: 'Ahmed',
  };
  const body = {
    confirmText: 'استعادة',
    expectedSha256: 'a'.repeat(64),
    password: SECRET,
  } as never;

  it('audit failure prevents any write: no safety backup, no restore', async () => {
    const { svc, createManual } = harness({
      dbUser: owner,
      auditFails: true,
    });
    await expect(
      svc.execute({ id: OWNER_ID } as never, 'bk-1', body),
    ).rejects.toBeInstanceOf(AuditUnavailableError);
    expect(createManual).not.toHaveBeenCalled();
  });

  it('rejected attempt (non-owner) is audited started+rejected, no write', async () => {
    const { svc, auditWrites, createManual } = harness({
      dbUser: { ...owner, email: 'other@example.com' },
    });
    await expect(
      svc.execute({ id: OWNER_ID } as never, 'bk-1', body),
    ).rejects.toThrow('الاستعادة لمالك المنصة بس');
    expect(createManual).not.toHaveBeenCalled();
    expect(auditWrites[0]).toContain('backup.restore_execute');
    expect(auditWrites[0]).toContain('started');
    expect(auditWrites[1]).toContain('rejected');
    expect(auditWrites.join(' ')).not.toContain(SECRET);
  });

  it('rejected confirm phrase is audited, no safety backup', async () => {
    const { svc, auditWrites, createManual } = harness({ dbUser: owner });
    await expect(
      svc.execute({ id: OWNER_ID } as never, 'bk-1', {
        confirmText: 'غلط',
      }),
    ).rejects.toThrow('كلمة التأكيد');
    expect(createManual).not.toHaveBeenCalled();
    expect(auditWrites[1]).toContain('rejected');
  });

  it('failed safety backup is audited failed without leaking the raw error', async () => {
    const { svc, auditWrites } = harness({
      dbUser: owner,
      safetyFails: true,
    });
    await expect(
      svc.execute({ id: OWNER_ID } as never, 'bk-1', body),
    ).rejects.toThrow('نسخة الأمان قبل الاستعادة فشلت');
    expect(auditWrites[0]).toContain('started');
    expect(auditWrites[1]).toContain('failed');
    expect(auditWrites.join(' ')).not.toContain(SECRET);
    expect(auditWrites.join(' ')).not.toContain('boom');
  });

  it('successful restore is audited started+succeeded with safety id, no secrets', async () => {
    const { svc, auditWrites, createManual } = harness({ dbUser: owner });
    const result = await svc.execute({ id: OWNER_ID } as never, 'bk-1', body);
    expect(result).toMatchObject({
      restored: true,
      safetyBackupId: 'safety-1',
    });
    expect(createManual).toHaveBeenCalledTimes(1);
    expect(auditWrites).toHaveLength(2);
    expect(auditWrites[0]).toContain('started');
    expect(auditWrites[1]).toContain('succeeded');
    expect(auditWrites[1]).toContain('safety-1');
    expect(auditWrites.join(' ')).not.toContain(SECRET);
    expect(auditWrites.join(' ')).not.toContain('استعادة\\"');
  });
});

describe('external media inventory preview (gap: missing inventory)', () => {
  const PHOTO = 'https://x.supabase.co/storage/v1/object/public/photos/a/b.jpg';

  it('missing inventory is UNKNOWN (null), never zero, with warning problem', () => {
    const doc = makeDoc();
    delete doc.manifest.external_media;
    const pv = restoreExternalMediaPreview(doc);
    expect(pv.known).toBe(false);
    expect(pv.refsDistinct).toBeNull();
    expect(pv.refsTotal).toBeNull();
    expect(pv.reconcile.status).toBe('unknown');
    expect(pv.reconcile.problems.join(' ')).toMatch(/inventory missing/);
  });

  it('null inventory with actual photo rows still unknown, recomputed exposed', () => {
    const doc = makeDoc();
    doc.manifest.external_media = null;
    doc.tables.users[0].photo = PHOTO;
    const pv = restoreExternalMediaPreview(doc);
    expect(pv.known).toBe(false);
    expect(pv.refsDistinct).toBeNull();
    expect(pv.reconcile.recomputedRefsDistinct).toBe(1);
  });

  it('complete zero inventory reconciles as match with known zero', () => {
    const pv = restoreExternalMediaPreview(makeDoc());
    expect(pv.known).toBe(true);
    expect(pv.refsDistinct).toBe(0);
    expect(pv.reconcile.status).toBe('match');
    expect(pv.reconcile.problems).toEqual([]);
  });

  it('declared inventory matching rows reconciles (reconcile bound to preview)', () => {
    const doc = makeDoc();
    doc.tables.users[0].photo = PHOTO;
    const { ExternalMediaCollector } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('./backup-math') as typeof import('./backup-math');
    const c = new ExternalMediaCollector();
    for (const rows of Object.values(doc.tables))
      for (const r of rows) c.addValue(r);
    doc.manifest.external_media = c.inventory();
    const pv = restoreExternalMediaPreview(doc);
    expect(pv.refsDistinct).toBe(1);
    expect(pv.byBucket).toEqual({ photos: 1 });
    expect(pv.reconcile.status).toBe('match');
  });

  it('tampered/partial inventory is mismatch, not trusted', () => {
    const doc = makeDoc();
    doc.tables.users[0].photo = PHOTO;
    // declared zero while a photo row exists (old partial shape too)
    doc.manifest.external_media = { storage_refs_distinct: 0 };
    const pv = restoreExternalMediaPreview(doc);
    expect(pv.known).toBe(true);
    expect(pv.reconcile.status).toBe('mismatch');
    expect(pv.reconcile.problems.join(' ')).toMatch(/storage_refs_distinct/);
    expect(pv.reconcile.problems.join(' ')).toMatch(/paths_sha256/);
    expect(pv.reconcile.recomputedRefsDistinct).toBe(1);
  });
});

describe('external media reconcile read-only (Hassan P0)', () => {
  const PHOTO = 'https://x.supabase.co/storage/v1/object/public/photos/a/b.jpg';
  function docWithPhoto() {
    const doc = makeDoc();
    doc.tables.users[0].photo = PHOTO;
    const { ExternalMediaCollector } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('./backup-math') as typeof import('./backup-math');
    const c = new ExternalMediaCollector();
    for (const rows of Object.values(doc.tables))
      for (const r of rows) c.addValue(r);
    doc.manifest.external_media = c.inventory();
    return doc;
  }

  it('names missing/extra/corrupt, mutates nothing, extra never deleted', () => {
    const doc = docWithPhoto();
    const actual = [
      { path: 'photos/extra.jpg', sizeBytes: 5 },
      { path: 'photos/a/b.jpg', sizeBytes: 10, sha256: 'bad' },
    ];
    const before = JSON.stringify(actual);
    const rec = reconcileExternalMediaReadOnly(doc, actual, {
      'photos/a/b.jpg': { sizeBytes: 10, sha256: 'good' },
    });
    expect(rec.status).toBe('mismatch');
    expect(rec.corrupt).toEqual(['photos/a/b.jpg']);
    expect(rec.extra).toEqual(['photos/extra.jpg']);
    expect(rec.missing).toEqual([]);
    expect(JSON.stringify(actual)).toBe(before);
    const missing = reconcileExternalMediaReadOnly(doc, []);
    expect(missing.status).toBe('mismatch');
    expect(missing.missing).toEqual(['photos/a/b.jpg']);
  });

  it('match with unverified meta; missing inventory is unknown', () => {
    const doc = docWithPhoto();
    const rec = reconcileExternalMediaReadOnly(doc, [
      { path: 'photos/a/b.jpg' },
    ]);
    expect(rec.status).toBe('match');
    expect(rec.unverified).toEqual(['photos/a/b.jpg']);
    delete doc.manifest.external_media;
    expect(reconcileExternalMediaReadOnly(doc, []).status).toBe('unknown');
  });

  it('empty object is corrupt; storageReconcile names missing, deletes nothing', async () => {
    const doc = docWithPhoto();
    const empty = reconcileExternalMediaReadOnly(doc, [
      { path: 'photos/a/b.jpg', sizeBytes: 0 },
    ]);
    expect(empty.status).toBe('mismatch');
    expect(empty.corrupt).toEqual(['photos/a/b.jpg']);

    const listed: string[] = [];
    const uploads = {
      configured: () => true,
      listBucketObjectsReadOnly: (bucket: string) => {
        listed.push(bucket);
        return Promise.resolve(
          bucket === 'photos'
            ? [{ path: 'photos/extra.jpg', sizeBytes: 5 }]
            : [],
        );
      },
    };
    const svc = new OwnerRestoreService(
      {} as never,
      {} as never,
      uploads as never,
    );
    const rec = await svc.storageReconcile(doc);
    expect(rec.status).toBe('mismatch');
    expect(rec.missing).toEqual(['photos/a/b.jpg']);
    expect(rec.extra).toEqual(['photos/extra.jpg']);
    expect(listed.sort()).toEqual(['photos', 'photos-private']);

    // Unconfigured storage is unknown, never a silent match.
    const bare = new OwnerRestoreService({} as never, {} as never);
    const unknown = await bare.storageReconcile(doc);
    expect(unknown.status).toBe('unknown');
    expect(unknown.problems.join(' ')).toMatch(/not configured/);
  });

  it('listing failure is unknown (never match/missing), all unverified', async () => {
    const doc = docWithPhoto();
    const svc = new OwnerRestoreService(
      {} as never,
      {} as never,
      {
        configured: () => true,
        listBucketObjectsReadOnly: () =>
          Promise.reject(new Error('storage down')),
      } as never,
    );
    const rec = await svc.storageReconcile(doc);
    expect(rec.status).toBe('unknown');
    expect(rec.problems.join(' ')).toMatch(/listing failed/);
    expect(rec.expectedCount).toBe(1);
    expect(rec.actualCount).toBe(0);
    // Not checked != missing: nothing is claimed absent or extra.
    expect(rec.missing).toEqual([]);
    expect(rec.extra).toEqual([]);
    expect(rec.corrupt).toEqual([]);
    expect(rec.unverifiedCount).toBe(1);
  });

  it('one bucket failing is unknown, no partial match from the other', async () => {
    const doc = docWithPhoto();
    const svc = new OwnerRestoreService(
      {} as never,
      {} as never,
      {
        configured: () => true,
        listBucketObjectsReadOnly: (bucket: string) =>
          bucket === 'photos'
            ? Promise.resolve([{ path: 'photos/a/b.jpg', sizeBytes: 10 }])
            : Promise.reject(new Error('private bucket down')),
      } as never,
    );
    const rec = await svc.storageReconcile(doc);
    expect(rec.status).toBe('unknown');
    expect(rec.unverifiedCount).toBe(1);
    expect(rec.missing).toEqual([]);
  });

  it('missing inventory + configured storage stays unknown, extras unclaimed', async () => {
    const doc = docWithPhoto();
    delete doc.manifest.external_media;
    const svc = new OwnerRestoreService(
      {} as never,
      {} as never,
      {
        configured: () => true,
        listBucketObjectsReadOnly: (bucket: string) =>
          Promise.resolve(
            bucket === 'photos'
              ? [
                  { path: 'photos/a/b.jpg', sizeBytes: 10 },
                  { path: 'photos/extra.jpg', sizeBytes: 5 },
                ]
              : [],
          ),
      } as never,
    );
    const rec = await svc.storageReconcile(doc);
    expect(rec.status).toBe('unknown');
    expect(rec.problems.join(' ')).toMatch(/inventory missing/);
    expect(rec.expectedCount).toBe(1);
    expect(rec.actualCount).toBe(2);
    expect(rec.missing).toEqual([]);
    expect(rec.extra).toEqual([]);
    expect(rec.unverifiedCount).toBe(1);
    // Pure layer: unknown names every expected path unverified.
    const pure = reconcileExternalMediaReadOnly(doc, []);
    expect(pure.unverified).toEqual(['photos/a/b.jpg']);
  });

  it('unconfigured storage: unverified = expected, missing unclaimed', async () => {
    const bare = new OwnerRestoreService({} as never, {} as never);
    const rec = await bare.storageReconcile(docWithPhoto());
    expect(rec.status).toBe('unknown');
    expect(rec.unverifiedCount).toBe(rec.expectedCount);
    expect(rec.missing).toEqual([]);
  });

  it('present non-empty is match + unverified, and the warning says so', async () => {
    const doc = docWithPhoto();
    const svc = new OwnerRestoreService(
      {} as never,
      {} as never,
      {
        configured: () => true,
        listBucketObjectsReadOnly: (bucket: string) =>
          Promise.resolve(
            bucket === 'photos'
              ? [{ path: 'photos/a/b.jpg', sizeBytes: 10 }]
              : [],
          ),
      } as never,
    );
    const rec = await svc.storageReconcile(doc);
    expect(rec.status).toBe('match');
    expect(rec.unverifiedCount).toBe(1);
    const w = storageReconcileWarnings(rec);
    expect(w.ar).toHaveLength(1);
    expect(w.en).toHaveLength(1);
    expect(w.ar[0]).toContain('غير مؤكد');
    expect(w.en[0]).toMatch(/unverified/);
    expect(w.en[0]).toContain('1');
  });

  it('warnings: mismatch/unknown named, clean match silent, Ar/En parallel', () => {
    const cases = [
      { status: 'mismatch', missing: ['x'], corrupt: [], unverifiedCount: 0 },
      { status: 'unknown', missing: [], corrupt: [], unverifiedCount: 3 },
      { status: 'match', missing: [], corrupt: [], unverifiedCount: 2 },
      { status: 'match', missing: [], corrupt: [], unverifiedCount: 0 },
    ] as const;
    for (const c of cases) {
      const w = storageReconcileWarnings({
        ...c,
        missing: [...c.missing],
        corrupt: [...c.corrupt],
      });
      expect(w.ar.length).toBe(w.en.length);
    }
    expect(
      storageReconcileWarnings({ ...cases[0], missing: ['x'], corrupt: [] })
        .en[0],
    ).toMatch(/missing/);
    expect(
      storageReconcileWarnings({ ...cases[1], missing: [], corrupt: [] }).en[0],
    ).toMatch(/not checked/);
    expect(
      storageReconcileWarnings({ ...cases[3], missing: [], corrupt: [] }),
    ).toEqual({ ar: [], en: [] });
  });

  it('extra-only listing: extra named, verdict match (never deleted)', () => {
    const doc = docWithPhoto();
    const rec = reconcileExternalMediaReadOnly(doc, [
      { path: 'photos/a/b.jpg', sizeBytes: 10 },
      { path: 'photos/extra.jpg', sizeBytes: 5 },
      { path: 'photos/extra.jpg', sizeBytes: 5 },
    ]);
    expect(rec.status).toBe('match');
    expect(rec.extra).toEqual(['photos/extra.jpg']);
    expect(rec.actualCount).toBe(2); // duplicate listing rows deduped
    expect(rec.unverified).toEqual(['photos/a/b.jpg']);
  });

  it('idempotency records preserved-then-cleared on restore, never replaced', () => {
    expect(RESTORE_PRESERVE_TABLES).toContain('action_idempotency_records');
    expect(RESTORE_CLEAR_TABLES).toContain('action_idempotency_records');
  });
});
