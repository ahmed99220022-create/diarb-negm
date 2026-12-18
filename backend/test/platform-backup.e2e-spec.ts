// النسخة الاحتياطية الكاملة e2e (HTTP على $API_BASE — نفس نمط
// test/app.e2e-spec.ts). الخادم لازم يكون على قاعدة بذر طازجة
// وPLATFORM_BACKUP_ENABLED=true وBUILD_COMMIT_SHA مضبوطًا.
// يغطي: إنشاء يدوي فوري، تنزيل يطابق البصمة/الحجم، اكتمال البيان
// (كل جدول بعدّه وبصمته، المستثنى موثق، إعدادات المنصة)، زائر 401
// وعميل 403 على كل المسارات، ممنوح صراحةً ينجح وبعد السحب 403،
// حذف، وصفوف تدقيق backup.*.
import { createHash } from 'crypto';
import { gunzipSync } from 'zlib';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { Client } = require('pg');

const BASE = process.env.API_BASE || 'http://localhost:3000';

async function req(
  method: string,
  path: string,
  token?: string,
  payload?: unknown,
) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body: body as Record<string, unknown> };
}

let seq = 0;
async function ownerToken(): Promise<string> {
  const pw = process.env.OWNER_PASSWORD;
  if (!pw) throw new Error('OWNER_PASSWORD env var is required');
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone: '01000000000',
    password: pw,
  });
  expect([200, 201]).toContain(status);
  return body.token as string;
}
async function freshCustomer() {
  const phone = `010${String(Date.now()).slice(-8, -1)}${seq++ % 10}`;
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'Backup test user عام',
  });
  expect(status).toBe(201);
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  expect([200, 201]).toContain(v.status);
  return { id: body.id as string, token: v.body.token as string };
}

describe('platform backup — owner button, nightly storage, audit', () => {
  let owner: string;
  let backupId: string;
  let fileName: string;
  let sha256: string;
  let sizeBytes: number;

  beforeAll(async () => {
    owner = await ownerToken();
  });

  it('status reports enabled for the owner', async () => {
    const { status, body } = await req('GET', '/admin/backups/status', owner);
    expect(status).toBe(200);
    expect(body.enabled).toBe(true);
  });

  it('guest gets 401 and a plain customer 403 on every backup route', async () => {
    const customer = await freshCustomer();
    for (const [method, path] of [
      ['GET', '/admin/backups'],
      ['POST', '/admin/backups'],
      ['GET', '/admin/backups/status'],
    ] as const) {
      expect((await req(method, path)).status).toBe(401);
      expect((await req(method, path, customer.token)).status).toBe(403);
    }
    const fakeId = '00000000-0000-4000-8000-000000000000';
    expect(
      (await req('GET', `/admin/backups/${fakeId}/download`, customer.token))
        .status,
    ).toBe(403);
    expect(
      (await req('DELETE', `/admin/backups/${fakeId}`, customer.token)).status,
    ).toBe(403);
  });

  it('owner creates a full backup immediately', async () => {
    // 409 = نسخة تانية شغالة (ليلية تعويضية عند الإقلاع مثلًا):
    // استنى تخلص وحاول تاني بدل ما السويت كلها تقع تتابعيًا.
    let status = 0;
    let body: Record<string, unknown> = {};
    for (let attempt = 0; attempt < 60; attempt++) {
      ({ status, body } = await req('POST', '/admin/backups', owner, {}));
      if (status !== 409) break;
      await new Promise((r) => setTimeout(r, 2000));
    }
    expect([200, 201]).toContain(status);
    expect(body.status).toBe('ready');
    expect(body.kind).toBe('manual');
    expect(String(body.fileName)).toMatch(
      /^diarb-negm-backup-manual-\d{8}-\d{6}-cairo-[0-9a-f]{8}\.json\.gz$/,
    );
    expect(Number(body.sizeBytes)).toBeGreaterThan(0);
    expect(String(body.sha256)).toMatch(/^[0-9a-f]{64}$/);
    expect(Number(body.tablesCount)).toBeGreaterThan(40);
    expect(Number(body.rowsTotal)).toBeGreaterThan(0);
    backupId = body.id as string;
    fileName = body.fileName as string;
    sha256 = body.sha256 as string;
    sizeBytes = Number(body.sizeBytes);
  });

  it('download matches stored sha256/size and the manifest is complete', async () => {
    const res = await fetch(`${BASE}/admin/backups/${backupId}/download`, {
      headers: { Authorization: `Bearer ${owner}` },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toContain(fileName);
    expect(res.headers.get('cache-control')).toContain('no-store');
    const buf = Buffer.from(await res.arrayBuffer());
    expect(buf.length).toBe(sizeBytes);
    expect(createHash('sha256').update(buf).digest('hex')).toBe(sha256);
    const doc = JSON.parse(gunzipSync(buf).toString('utf8'));
    expect(doc.format).toBe('diarb-negm-backup');
    expect(doc.format_version).toBe(1);
    expect(doc.app_commit).toBeTruthy();
    const names = doc.manifest.tables.map((t: { name: string }) => t.name);
    expect(names).toContain('users');
    expect(names).toContain('app_config');
    expect(names).toContain('audit_log');
    expect(names).not.toContain('platform_backups');
    expect(names).not.toContain('platform_backup_chunks');
    expect(doc.manifest.excluded.map((e: { name: string }) => e.name)).toEqual(
      expect.arrayContaining(['platform_backups', 'platform_backup_chunks']),
    );
    for (const t of doc.manifest.tables) {
      expect(doc.tables[t.name]).toHaveLength(t.row_count);
      expect(t.content_sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(Array.isArray(t.columns) && t.columns.length).toBeTruthy();
      expect(t.rls.enabled).toBe(true);
    }
    expect(doc.manifest.tables_count).toBe(names.length);
    expect(doc.platform_settings.app_config).toEqual(doc.tables.app_config);
    expect(Array.isArray(doc.manifest.sequences)).toBe(true);
    expect(doc.manifest.env_var_names_expected).toContain('DATABASE_URL');
    // أسماء متغيرات فقط — لا قيم أسرار في الملف
    expect(JSON.stringify(doc.manifest.env_var_names_expected)).not.toContain(
      'postgres://',
    );
  });

  it('list shows the backup with totals and quota', async () => {
    const { status, body } = await req('GET', '/admin/backups', owner);
    expect(status).toBe(200);
    const rows = body.backups as Array<Record<string, unknown>>;
    const mine = rows.find((r) => r.id === backupId);
    expect(mine).toBeTruthy();
    expect(mine!.status).toBe('ready');
    const totals = body.totals as Record<string, unknown>;
    expect(Number(totals.backupsBytes)).toBeGreaterThanOrEqual(sizeBytes);
    expect(Number(totals.quotaBytes)).toBeGreaterThan(0);
  });

  it('explicitly granted user succeeds; after revoke 403 again', async () => {
    const granted = await freshCustomer();
    const roleName = `backup-grant-${Date.now()}`;
    const role = await req('POST', '/admin/roles', owner, {
      name: roleName,
      permissions: ['admin.backup'],
    });
    expect([200, 201]).toContain(role.status);
    const roleId = role.body.id as string;
    const assign = await req(
      'POST',
      `/admin/users/${granted.id}/assign-role`,
      owner,
      {
        customRoleId: roleId,
      },
    );
    expect([200, 201]).toContain(assign.status);
    expect((await req('GET', '/admin/backups', granted.token)).status).toBe(
      200,
    );
    const dl = await fetch(`${BASE}/admin/backups/${backupId}/download`, {
      headers: { Authorization: `Bearer ${granted.token}` },
    });
    expect(dl.status).toBe(200);
    await dl.arrayBuffer();
    const revoke = await req(
      'POST',
      `/admin/users/${granted.id}/assign-role`,
      owner,
      {
        customRoleId: null,
      },
    );
    expect([200, 201]).toContain(revoke.status);
    expect((await req('GET', '/admin/backups', granted.token)).status).toBe(
      403,
    );
  });

  it('D-BK1: admin.backup planted in the base customer role row still gives a plain customer 403 everywhere', async () => {
    const dbUrl = process.env.DATABASE_URL || process.env.E2E_DB_URL;
    expect(dbUrl).toBeTruthy();
    const db = new Client({ connectionString: dbUrl });
    await db.connect();
    const customer = await freshCustomer();
    let original: unknown = null;
    try {
      const row = (
        await db.query(
          `SELECT id, permissions FROM roles WHERE name = 'customer'`,
        )
      ).rows[0];
      expect(row).toBeTruthy();
      original = row.permissions;
      const planted = [
        ...new Set([...(row.permissions ?? []), 'admin.backup']),
      ];
      await db.query(`UPDATE roles SET permissions = $1::jsonb WHERE id = $2`, [
        JSON.stringify(planted),
        row.id,
      ]);
      // Team L: admin.* planted on a base role is stripped from
      // effective permissions AND the guard still refuses.
      const eff = await req('GET', '/auth/permissions', customer.token);
      expect(eff.body.permissions).not.toContain('admin.backup');
      for (const [method, path] of [
        ['GET', '/admin/backups'],
        ['POST', '/admin/backups'],
        ['GET', '/admin/backups/status'],
        ['GET', `/admin/backups/${backupId}/download`],
        ['DELETE', `/admin/backups/${backupId}`],
      ] as const) {
        expect((await req(method, path, customer.token)).status).toBe(403);
      }
      // وكتابتها عبر API على الدور الأساسي مرفوضة أصلًا.
      const upd = await req('PATCH', `/admin/roles/${row.id}`, owner, {
        permissions: ['admin.backup'],
      });
      expect(upd.status).toBe(400);
      const cre = await req('POST', '/admin/roles', owner, {
        name: 'customer',
        permissions: ['admin.backup'],
      });
      expect(cre.status).toBe(400);
    } finally {
      if (original !== null) {
        await db.query(
          `UPDATE roles SET permissions = $1::jsonb WHERE name = 'customer'`,
          [JSON.stringify(original)],
        );
      }
      await db.end();
    }
  });

  it('D-BK1: scoped assignment of a backup role is refused; non-UUID ids are 404 not 500', async () => {
    const dbUrl = process.env.DATABASE_URL || process.env.E2E_DB_URL;
    expect(dbUrl).toBeTruthy();
    const db = new Client({ connectionString: dbUrl });
    await db.connect();
    try {
      const vendor = (
        await db.query(`SELECT id FROM vendors ORDER BY "createdAt" LIMIT 1`)
      ).rows[0];
      expect(vendor).toBeTruthy();
      const target = await freshCustomer();
      const role = await req('POST', '/admin/roles', owner, {
        name: `backup-scoped-${Date.now()}`,
        permissions: ['admin.backup'],
      });
      expect([200, 201]).toContain(role.status);
      const assign = await req(
        'POST',
        `/admin/users/${target.id}/assign-role`,
        owner,
        {
          customRoleId: role.body.id,
          scopeVendorId: vendor.id,
        },
      );
      expect(assign.status).toBe(400);
      expect((await req('GET', '/admin/backups', target.token)).status).toBe(
        403,
      );
    } finally {
      await db.end();
    }
    const dl = await fetch(`${BASE}/admin/backups/not-a-uuid/download`, {
      headers: { Authorization: `Bearer ${owner}` },
    });
    expect(dl.status).toBe(404);
    await dl.arrayBuffer();
    expect(
      (await req('DELETE', '/admin/backups/not-a-uuid', owner)).status,
    ).toBe(404);
  });

  it('audit rows exist for created/downloaded/denied/grant/revoke', async () => {
    const { status, body } = await req(
      'GET',
      '/admin/audit-log?q=backup&limit=200',
      owner,
    );
    expect(status).toBe(200);
    const rows = (
      Array.isArray(body) ? body : (body.rows ?? body.items ?? [])
    ) as Array<Record<string, unknown>>;
    const actions = rows.map((r) => String(r.action));
    expect(actions).toContain('backup.created');
    expect(actions).toContain('backup.download_started');
    expect(actions).toContain('backup.downloaded');
    expect(actions).toContain('backup.access_denied');
    expect(actions).toContain('backup.permission_granted');
    expect(actions).toContain('backup.permission_revoked');
  });

  it('owner deletes the backup and it leaves the list', async () => {
    const del = await req('DELETE', `/admin/backups/${backupId}`, owner);
    expect([200, 201]).toContain(del.status);
    const { body } = await req('GET', '/admin/backups', owner);
    const rows = body.backups as Array<Record<string, unknown>>;
    expect(rows.find((r) => r.id === backupId)).toBeUndefined();
    const dl = await fetch(`${BASE}/admin/backups/${backupId}/download`, {
      headers: { Authorization: `Bearer ${owner}` },
    });
    expect(dl.status).toBe(404);
  });
});
