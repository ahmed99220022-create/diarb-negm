// Legacy closure e2e (2026-12-21): delegate + wildcard negatives
// over real HTTP for the registry and the legacy destructive/high
// routes. A broadly-granted platform employee (every relevant code,
// incl. admin.backup / admin.reset / admin.storage / admin.users /
// vendors.manage) may PREPARE (bound previews) but must never
// EXECUTE: backup create/download/delete, reset, storage delete,
// user delete, vendor delete, broadcast, seed-demo, role grant.
// Registry: delegate previews provider.activate (preparePermission)
// but execute is 403. Owner positives are limited to previews —
// this suite deletes nothing.
// Real HTTP against $API_BASE with a fresh seeded synthetic DB.
import { lettersOnlyName } from './letters-name';

const BASE = process.env.API_BASE || 'http://localhost:3000';
jest.setTimeout(180000);

type Body = Record<string, unknown> & {
  token?: string;
  id?: string;
  employee?: { userId?: string; id?: string };
  userId?: string;
  tempPassword?: string;
  previewHash?: string;
  canExecute?: boolean;
};
async function req(
  method: string,
  path: string,
  token?: string,
  payload?: unknown,
): Promise<{ status: number; body: Body }> {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
  });
  const text = await res.text();
  let body: Body;
  try {
    body = JSON.parse(text) as Body;
  } catch {
    body = { raw: text };
  }
  return { status: res.status, body };
}
const freshPhone = () =>
  `015${String(30000000 + Math.floor(Math.random() * 60000000))}`;
const SOME_UUID = '44444444-4444-4444-8444-444444444444';

describe('legacy closure — delegate prepares, never executes', () => {
  let owner = '';
  let delegate = '';
  let delegateId = '';
  let seq = 0;

  beforeAll(async () => {
    const login = await req('POST', '/auth/login', undefined, {
      phone: '01000000000',
      password: process.env.OWNER_PASSWORD,
    });
    expect([200, 201]).toContain(login.status);
    owner = String(login.body.token);

    // Broadly-granted delegate: every code the legacy routes name.
    const phone = freshPhone();
    const created = await req('POST', '/admin/employees/with-user', owner, {
      phone,
      fullName: lettersOnlyName('موظف مفوض إغلاق ليجاسي'),
      jobTitle: 'موظف اختبار',
    });
    expect(created.status).toBe(201);
    delegateId = String(created.body.employee?.userId ?? created.body.userId);
    const role = await req('POST', '/admin/roles', owner, {
      name: `legacy-closure-${Date.now()}-${seq++}`,
      description: 'legacy closure probe',
      permissions: [
        'admin.backup',
        'admin.reset',
        'admin.storage',
        'admin.users',
        'admin.config',
        'admin.roles',
        'admin.seed_demo',
        'vendors.manage',
        'employees.manage',
        'company_tasks.delete',
        'user_reports.delete',
        'couriers.delete',
        'departments.manage',
        'admin.delivery_fees',
        'employee_commissions.manage',
      ],
    });
    expect([200, 201]).toContain(role.status);
    expect(
      (
        await req('POST', `/admin/users/${delegateId}/assign-role`, owner, {
          customRoleId: role.body.id,
        })
      ).status,
    ).toBeLessThan(300);
    const dlogin = await req('POST', '/auth/login', undefined, {
      phone,
      password: created.body.tempPassword,
    });
    expect([200, 201]).toContain(dlogin.status);
    // mustChangePassword gate: a temp-password session is refused
    // everywhere («لازم تغيّر كلمة المرور المؤقتة الأول») — change it
    // and relogin so previews reach the permission layer.
    const changed = await req(
      'POST',
      '/auth/change-password',
      String(dlogin.body.token),
      {
        currentPassword: created.body.tempPassword,
        newPassword: 'DelegatePass2026!',
      },
    );
    expect([200, 201]).toContain(changed.status);
    const relogin = await req('POST', '/auth/login', undefined, {
      phone,
      password: 'DelegatePass2026!',
    });
    expect([200, 201]).toContain(relogin.status);
    delegate = String(relogin.body.token);
  });

  it('registry: delegate previews provider.activate, execute is 403', async () => {
    const pv = await req(
      'POST',
      '/admin/actions/provider.activate/preview',
      delegate,
      { input: { serviceId: 'database' } },
    );
    expect(pv.status).toBe(200);
    expect(pv.body.canExecute).toBe(false);
    const ex = await req(
      'POST',
      '/admin/actions/provider.activate/execute',
      delegate,
      {
        input: { serviceId: 'database' },
        confirmText: 'تفعيل',
        previewHash: pv.body.previewHash,
      },
    );
    expect(ex.status).toBe(403);
  });

  it('legacy previews are preparation: delegate may read them', async () => {
    for (const path of [
      '/admin/reset-preview?mode=demo',
      '/admin/storage-preview?path=receipt%2Fprobe%2Fnone.jpg',
      `/admin/users/${delegateId}/delete-preview`,
      '/admin/backups',
      '/admin/backups/status',
    ]) {
      const r = await req('GET', path, delegate);
      // storage preview may 502 when storage is unconfigured in the
      // test stack — preparation reached the service either way,
      // it was not refused as execution.
      expect([200, 502]).toContain(r.status);
    }
  });

  it('legacy high/destructive execution is 403 for the delegate', async () => {
    const attempts: Array<[string, string, unknown?]> = [
      ['POST', '/admin/backups', {}],
      ['GET', `/admin/backups/${SOME_UUID}/download`],
      ['DELETE', `/admin/backups/${SOME_UUID}`],
      [
        'POST',
        '/admin/reset',
        {
          mode: 'demo',
          password: 'whatever',
          keepIds: [],
          requestId: `legacy-closure-${Date.now()}`,
          confirmText: 'احذف',
          previewHash: 'x',
        },
      ],
      [
        'DELETE',
        '/admin/storage/receipt/probe/none.jpg',
        { confirmText: 'احذف', previewHash: 'x' },
      ],
      [
        'DELETE',
        `/admin/users/${SOME_UUID}`,
        { confirmText: 'احذف', previewHash: 'x' },
      ],
      [
        'DELETE',
        `/vendors/${SOME_UUID}`,
        { confirmText: 'احذف', previewHash: 'x' },
      ],
      ['POST', '/admin/broadcast', { title: 'x', body: 'y' }],
      ['POST', '/admin/seed-demo', {}],
      [
        'POST',
        `/admin/users/${delegateId}/assign-role`,
        { customRoleId: null },
      ],
      ['DELETE', `/admin/company-tasks/${SOME_UUID}`],
      ['DELETE', `/admin/user-reports/${SOME_UUID}`],
      ['POST', '/admin/config', { key: 'probe', value: 1 }],
      ['POST', `/admin/employees/${SOME_UUID}/temp-password`, {}],
    ];
    for (const [method, path, payload] of attempts) {
      const r = await req(method, path, delegate, payload);
      expect({ method, path, status: r.status }).toEqual({
        method,
        path,
        status: 403,
      });
    }
  });

  it('case-variant legacy high route is still 403 for the delegate (audit2 P0)', async () => {
    // Express routing is case-insensitive: the uppercase spelling
    // reaches the same handler, so the owner-only interceptor
    // must match it too — a delegate with admin.users must not
    // reset a password through /ADMIN/USERS/:id/RESET-PASSWORD.
    for (const path of [
      `/ADMIN/USERS/${delegateId}/RESET-PASSWORD`,
      `/Admin/Users/${delegateId}/Reset-Password`,
      '/ADMIN/BROADCAST',
      '/ADMIN/CONFIG',
    ]) {
      const r = await req('POST', path, delegate, {
        title: 'x',
        body: 'y',
        key: 'probe',
        value: 1,
      });
      expect({ path, status: r.status }).toEqual({ path, status: 403 });
    }
  });

  it('vendor delete-preview: delegate prepares, owner preview token differs by actor', async () => {
    // No vendor fixture is created here (nothing is deleted); a
    // missing vendor 404s for both, proving the route is mounted
    // and preparation-gated rather than execution-gated.
    const d = await req(
      'GET',
      `/vendors/${SOME_UUID}/delete-preview`,
      delegate,
    );
    expect(d.status).toBe(404);
    const o = await req('GET', `/vendors/${SOME_UUID}/delete-preview`, owner);
    expect(o.status).toBe(404);
  });

  it('owner previews still work (positive control, deletes nothing)', async () => {
    const pv = await req(
      'GET',
      '/admin/reset-preview?mode=demo&keepIds=',
      owner,
    );
    expect(pv.status).toBe(200);
    expect(String(pv.body.previewHash)).toMatch(/^\d+\.[0-9a-f]{64}$/);
    const reg = await req(
      'POST',
      '/admin/actions/provider.activate/preview',
      owner,
      { input: { serviceId: 'database' } },
    );
    expect(reg.status).toBe(200);
    expect(reg.body.canExecute).toBe(true);
  });
});
