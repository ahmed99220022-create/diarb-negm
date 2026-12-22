// Authz decisions 1+2+4 (2026-12-22, cluster-b §ج + analysis):
//  1) permissions-import: authz FIRST — out-of-scope / no-ceiling
//     actors get 403 whatever the payload; an authorized actor with
//     an invalid payload gets 400.
//  2) employee-commissions: explicit vendorId outside the caller's
//     scope is a hard 403 (never a silent zero); self scope is the
//     default (employee_commissions.view), whole-team read needs the
//     separate employee_commissions.view_all grant.
//  4) vendor_team.manage includes reading HIS vendor's team with
//     minimal fields; vendor_team.view is read-only; granting
//     permissions needs the explicit vendor_team.grant ceiling code
//     and stays inside the granter's own effective codes (never
//     vendor_team.* propagation, never self), audited + notified.
// Decision 3 (customer reschedule) is a product decision — untouched.
// Real HTTP, synthetic data only, fresh seeded DB per suite.
import { lettersOnlyName } from './letters-name';

const BASE = process.env.API_BASE || 'http://localhost:3000';
jest.setTimeout(240000);

type Body = Record<string, unknown> & {
  id?: string;
  token?: string;
  code?: string;
  tempPassword?: string;
  employee?: { id?: string; userId?: string };
  userId?: string;
  scope?: string;
  totals?: { commission?: number; executedCount?: number };
  employees?: Array<{
    employeeId?: string;
    vendors?: Array<{ vendorId?: string }>;
  }>;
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

async function reqFile(
  path: string,
  token?: string,
): Promise<{ status: number; body: string }> {
  const form = new FormData();
  form.append(
    'file',
    new Blob(['member,code\n'], { type: 'text/csv' }),
    'perms.csv',
  );
  const res = await fetch(BASE + path, {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: form,
  });
  return { status: res.status, body: await res.text().catch(() => '') };
}

let phoneSeq = 0;
const freshPhone = () =>
  `015${String(40000000 + Math.floor(Math.random() * 50000000) + phoneSeq++)}`;

async function freshUser(tag: string) {
  const phone = freshPhone();
  const name = lettersOnlyName(`مستخدم قرارات صلاحيات ${tag}`);
  const r = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: name,
  });
  expect(r.status).toBe(201);
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: r.body.code,
  });
  expect([200, 201]).toContain(v.status);
  return { phone, id: String(r.body.id), token: String(v.body.token), name };
}

type FreshUser = Awaited<ReturnType<typeof freshUser>>;

describe('authz decisions 1+2+4 — role x scope x toggle x grant matrix', () => {
  let owner = '';
  let vendorA = '';
  let vendorB = '';
  let ownerA: FreshUser;
  let ownerB: FreshUser;
  let mgr: FreshUser; // vendor_team.manage on A
  let viewer: FreshUser; // vendor_team.view on A
  let granter: FreshUser; // manage+grant+products.create+orders.view on A
  let plain: FreshUser; // products.create on A only
  let target: FreshUser; // orders.view on A
  let customer: FreshUser;
  const inviteStatus: Record<string, number> = {};
  const memberRowId: Record<string, string> = {};
  // commission actors
  let empA = { employeeId: '', userId: '', token: '' };
  let empB = { employeeId: '', userId: '', token: '' };
  let accountant = { employeeId: '', userId: '', token: '' };
  let viewAllRoleStatus = 0;

  async function freshEmployee(tag: string) {
    const phone = freshPhone();
    const created = await req('POST', '/admin/employees/with-user', owner, {
      phone,
      fullName: lettersOnlyName(`موظف عمولة قرارات ${tag}`),
      jobTitle: 'موظف مبيعات',
    });
    expect(created.status).toBe(201);
    const login = await req('POST', '/auth/login', undefined, {
      phone,
      password: created.body.tempPassword,
    });
    expect([200, 201]).toContain(login.status);
    const changed = await req(
      'POST',
      '/auth/change-password',
      String(login.body.token),
      { currentPassword: created.body.tempPassword, newPassword: 'EmpPass2026!' },
    );
    expect([200, 201]).toContain(changed.status);
    const relogin = await req('POST', '/auth/login', undefined, {
      phone,
      password: 'EmpPass2026!',
    });
    expect([200, 201]).toContain(relogin.status);
    return {
      employeeId: String(created.body.employee?.id),
      userId: String(created.body.employee?.userId ?? created.body.userId),
      token: String(relogin.body.token),
    };
  }

  async function assignRole(userId: string, permissions: string[]) {
    const role = await req('POST', '/admin/roles', owner, {
      name: `authz124-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
      description: 'authz decisions probe',
      permissions,
    });
    if (![200, 201].includes(role.status)) return role.status;
    const as = await req('POST', `/admin/users/${userId}/assign-role`, owner, {
      customRoleId: role.body.id,
    });
    expect([200, 201]).toContain(as.status);
    return role.status;
  }

  beforeAll(async () => {
    const login = await req('POST', '/auth/login', undefined, {
      phone: '01000000000',
      password: process.env.OWNER_PASSWORD,
    });
    expect([200, 201]).toContain(login.status);
    owner = String(login.body.token);

    empA = await freshEmployee('أ');
    empB = await freshEmployee('ب');
    accountant = await freshEmployee('محاسب');
    await assignRole(empA.userId, ['employee_commissions.view']);
    await assignRole(empB.userId, ['employee_commissions.view']);
    viewAllRoleStatus = await assignRole(accountant.userId, [
      'employee_commissions.view',
      'employee_commissions.view_all',
    ]);

    const catsRes = await req('GET', '/categories');
    expect(catsRes.status).toBe(200);
    const cats = Object.fromEntries(
      (catsRes.body as unknown as Array<{ slug: string; id: string }>).map(
        (c) => [c.slug, c.id],
      ),
    );
    const makeVendor = async (
      vendorUser: FreshUser,
      name: string,
      recruiterId: string,
    ): Promise<string> => {
      const v = await req('POST', '/vendors', vendorUser.token, {
        nameAr: name,
        categoryId: cats.pharmacies,
        phone: '01000000003',
        city: 'ديرب نجم',
        area: 'وسط البلد',
        lat: 30.751545,
        lng: 31.457491,
        paymentDetails: {
          wallets: { vodafone: '01044444444' },
          walletNames: { vodafone: name },
          instapay: 'authz124@instapay',
          instapayName: name,
        },
      });
      expect([200, 201]).toContain(v.status);
      const vid = String(v.body.id);
      const ap = await req('POST', `/vendors/${vid}/approve`, owner, {
        categoryId: cats.pharmacies,
        revenueModel: 'subscription',
        amountMonthly: 300,
        commissionPercent: 0,
        recruitedByEmployeeId: recruiterId,
      });
      expect([200, 201]).toContain(ap.status);
      const sub = await req(
        'POST',
        `/subscriptions/vendor/${vid}/submit-receipt`,
        vendorUser.token,
        {
          method: 'instapay',
          receiptNumber: `A124-${vid.slice(0, 8)}-${Date.now()}`,
          amount: 300,
        },
      );
      expect([200, 201]).toContain(sub.status);
      const cf = await req(
        'POST',
        `/subscriptions/receipts/${String(sub.body.id)}/confirm`,
        owner,
        { reason: 'تحقق' },
      );
      expect([200, 201]).toContain(cf.status);
      return vid;
    };
    ownerA = await freshUser('صاحب أ');
    ownerB = await freshUser('صاحب ب');
    vendorA = await makeVendor(ownerA, 'صيدلية قرارات أ', empA.employeeId);
    vendorB = await makeVendor(ownerB, 'صيدلية قرارات ب', empB.employeeId);

    // One paid order on A so empA's self report is non-zero.
    const rate = await req(
      'PATCH',
      `/admin/employees/${empA.employeeId}/commission-rate`,
      owner,
      { ratePercent: 2 },
    );
    expect([200, 201]).toContain(rate.status);
    const prod = await req('POST', `/vendors/${vendorA}/products`, ownerA.token, {
      nameAr: 'منتج قرارات',
      description: 'وصف',
      categoryId: cats.pharmacies,
      price: 100,
      stock: 1000,
    });
    expect([200, 201]).toContain(prod.status);
    customer = await freshUser('عميل');
    const order = await req('POST', '/orders', customer.token, {
      vendorId: vendorA,
      items: [{ productId: prod.body.id, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'vodafone_cash',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(order.status);
    const rc = await req(
      'POST',
      `/orders/${String(order.body.id)}/receipt`,
      customer.token,
      {
        method: 'vodafone_cash',
        receiptNumber: `A124-${Date.now()}`,
        amount: Number(order.body.total),
      },
    );
    expect([200, 201]).toContain(rc.status);
    const conf = await req(
      'POST',
      `/orders/${String(order.body.id)}/confirm-payment`,
      ownerA.token,
    );
    expect([200, 201]).toContain(conf.status);

    const addMember = async (
      key: string,
      user: FreshUser,
      permissions: string[],
    ) => {
      const inv = await req('POST', `/vendors/${vendorA}/team`, ownerA.token, {
        name: user.name,
        phone: user.phone,
        role: 'manager',
        permissions,
      });
      inviteStatus[key] = inv.status;
      if ([200, 201].includes(inv.status)) {
        const acc = await req(
          'POST',
          `/team-invitations/${String(inv.body.id)}/accept`,
          user.token,
          {},
        );
        expect([200, 201]).toContain(acc.status);
      }
    };
    mgr = await freshUser('مدير');
    viewer = await freshUser('قارئ');
    granter = await freshUser('مانح');
    plain = await freshUser('عادي');
    target = await freshUser('هدف');
    await addMember('mgr', mgr, ['vendor_team.manage']);
    await addMember('viewer', viewer, ['vendor_team.view']);
    await addMember('granter', granter, [
      'vendor_team.manage',
      'vendor_team.grant',
      'products.create',
      'orders.view',
    ]);
    await addMember('plain', plain, ['products.create']);
    await addMember('target', target, ['orders.view']);
    const team = await req('GET', `/vendors/${vendorA}/team`, ownerA.token);
    expect(team.status).toBe(200);
    for (const row of team.body as unknown as Array<{
      id: string;
      userId: string;
    }>) {
      const key = { [mgr.id]: 'mgr', [viewer.id]: 'viewer', [granter.id]: 'granter', [plain.id]: 'plain', [target.id]: 'target' }[row.userId];
      if (key) memberRowId[key] = row.id;
    }
  });

  it('decision 2 body check: other-vendor vendorId is 403, never a silent zero', async () => {
    const mine = await req('GET', '/admin/employee-commissions', empA.token);
    expect(mine.status).toBe(200);
    expect(mine.body.scope).toBe('employee');
    expect(Number(mine.body.totals?.commission)).toBeGreaterThan(0);
    expect(mine.body.employees?.length).toBe(1);
    expect(mine.body.employees?.[0]?.employeeId).toBe(empA.employeeId);
    // Own recruited vendor filter stays 200.
    const ownVendor = await req('GET',
      `/admin/employee-commissions?vendorId=${vendorA}`,
      empA.token,
    );
    expect(ownVendor.status).toBe(200);
    // Other employee's vendor: explicit 403 (before fix this was 200
    // with a self-scoped zero body — log it as the severity evidence).
    const other = await req('GET',
      `/admin/employee-commissions?vendorId=${vendorB}`,
      empA.token,
    );
    // eslint-disable-next-line no-console
    console.log(
      `DECISION2 other-vendor status=${other.status} body=${JSON.stringify(other.body).slice(0, 600)}`,
    );
    expect(other.status).toBe(403);
    const otherEmp = await req('GET',
      `/admin/employee-commissions?employeeId=${empB.employeeId}`,
      empA.token,
    );
    expect(otherEmp.status).toBe(403);
    // Customer / no grant: 403. Unauthenticated: 401.
    expect((await req('GET', '/admin/employee-commissions', customer.token)).status).toBe(403);
    expect((await req('GET', '/admin/employee-commissions')).status).toBe(401);
  });

  it('decision 2: view_all is a separate whole-team grant; view stays self-only', async () => {
    expect([200, 201]).toContain(viewAllRoleStatus);
    const all = await req('GET', '/admin/employee-commissions', accountant.token);
    expect(all.status).toBe(200);
    const ids = (all.body.employees ?? []).map((e) => e.employeeId);
    expect(ids).toContain(empA.employeeId);
    expect(ids).toContain(empB.employeeId);
    const byVendor = await req('GET',
      `/admin/employee-commissions?vendorId=${vendorB}`,
      accountant.token,
    );
    expect(byVendor.status).toBe(200);
    const byEmp = await req('GET',
      `/admin/employee-commissions?employeeId=${empB.employeeId}`,
      accountant.token,
    );
    expect(byEmp.status).toBe(200);
    // Owner unchanged: all + any filter.
    expect(
      (await req('GET', `/admin/employee-commissions?vendorId=${vendorB}`, owner)).status,
    ).toBe(200);
  });

  it('decision 4: manage and view read HIS team minimal; others 403', async () => {
    expect([200, 201]).toContain(inviteStatus.viewer);
    expect([200, 201]).toContain(inviteStatus.granter);
    for (const actor of [mgr, viewer, granter]) {
      const team = await req('GET', `/vendors/${vendorA}/team`, actor.token);
      expect(team.status).toBe(200);
      const rows = team.body as unknown as Array<Record<string, unknown>>;
      expect(rows.length).toBeGreaterThanOrEqual(5);
      for (const row of rows) {
        // Minimal fields: no phone, no windows, no delegation, no scopes.
        expect(row.phone ?? null).toBeNull();
        expect(row.permissionWindows).toBeUndefined();
        expect(row.emergencyDelegation).toBeUndefined();
        expect(row.resourceScopes).toBeUndefined();
        expect(row.name ?? row.fullName).toBeTruthy();
        expect(row.role).toBeTruthy();
        expect(row.status).toBeTruthy();
        expect(Array.isArray(row.effectivePermissions)).toBe(true);
      }
      // Other vendor's team: 403 for every scoped actor.
      expect(
        (await req('GET', `/vendors/${vendorB}/team`, actor.token)).status,
      ).toBe(403);
    }
    // Plain member (no view/manage) and customer: 403. Owner: full view.
    expect((await req('GET', `/vendors/${vendorA}/team`, plain.token)).status).toBe(403);
    expect((await req('GET', `/vendors/${vendorA}/team`, customer.token)).status).toBe(403);
    expect((await req('GET', `/vendors/${vendorA}/team`)).status).toBe(401);
    const ownerTeam = await req('GET', `/vendors/${vendorA}/team`, ownerA.token);
    expect(ownerTeam.status).toBe(200);
    const ownerRows = ownerTeam.body as unknown as Array<Record<string, unknown>>;
    expect(ownerRows.some((r) => r.phone)).toBe(true);
  });

  it('decision 4 toggles: disabling view/manage kills the read, clearing restores', async () => {
    const off = await req(
      'PUT',
      `/vendors/${vendorA}/employee-options`,
      ownerA.token,
      { optionKey: 'vendor_team.view', enabled: false, memberId: memberRowId.viewer },
    );
    expect([200, 201]).toContain(off.status);
    expect((await req('GET', `/vendors/${vendorA}/team`, viewer.token)).status).toBe(403);
    const clear = await req(
      'DELETE',
      `/vendors/${vendorA}/employee-options?optionKey=vendor_team.view&memberId=${memberRowId.viewer}`,
      ownerA.token,
    );
    expect([200, 201]).toContain(clear.status);
    expect((await req('GET', `/vendors/${vendorA}/team`, viewer.token)).status).toBe(200);
    // Manage disabled: manage-implied read dies too.
    const offMgr = await req(
      'PUT',
      `/vendors/${vendorA}/employee-options`,
      ownerA.token,
      { optionKey: 'vendor_team.manage', enabled: false, memberId: memberRowId.mgr },
    );
    expect([200, 201]).toContain(offMgr.status);
    expect((await req('GET', `/vendors/${vendorA}/team`, mgr.token)).status).toBe(403);
    await req(
      'DELETE',
      `/vendors/${vendorA}/employee-options?optionKey=vendor_team.manage&memberId=${memberRowId.mgr}`,
      ownerA.token,
    );
    expect((await req('GET', `/vendors/${vendorA}/team`, mgr.token)).status).toBe(200);
  });

  it('decision 1: import authz first — 403 out of ceiling, 400 invalid inside', async () => {
    for (const vid of [vendorA, vendorB]) {
      for (const actor of [mgr, viewer, plain, customer]) {
        expect(
          (await reqFile(`/vendors/${vid}/team/permissions-import`, actor.token)).status,
        ).toBe(403);
        expect(
          (await reqFile(`/vendors/${vid}/team/permissions-import/preview`, actor.token)).status,
        ).toBe(403);
        expect(
          (await req('GET', `/vendors/${vid}/team/permissions-import/template`, actor.token)).status,
        ).toBe(403);
      }
    }
    expect(
      (await reqFile(`/vendors/${vendorA}/team/permissions-import`)).status,
    ).toBe(401);
    // Authorized actors (activity owner, ceiling granter) with an
    // invalid payload (no fingerprint / malformed file): 400, not 403.
    expect(
      (await reqFile(`/vendors/${vendorA}/team/permissions-import`, ownerA.token)).status,
    ).toBe(400);
    expect(
      (await reqFile(`/vendors/${vendorA}/team/permissions-import`, granter.token)).status,
    ).toBe(400);
    expect(
      (await reqFile(`/vendors/${vendorA}/team/permissions-import/preview`, ownerA.token)).status,
    ).toBe(400);
    expect(
      (await req('GET', `/vendors/${vendorA}/team/permissions-import/template`, ownerA.token)).status,
    ).toBe(200);
    expect(
      (await req('GET', `/vendors/${vendorA}/team/permissions-import/template`, granter.token)).status,
    ).toBe(200);
    // Granter on the OTHER vendor is still out of scope: 403.
    expect(
      (await reqFile(`/vendors/${vendorB}/team/permissions-import`, granter.token)).status,
    ).toBe(403);
  });

  it('decision 4 ceiling: manage edits role/status only; grant stays in own codes', async () => {
    // Manager (no grant code): permission edit 403, role edit 200.
    const mgrPerm = await req(
      'PATCH',
      `/vendors/${vendorA}/team/${memberRowId.target}`,
      mgr.token,
      { permissions: ['orders.view', 'products.create'] },
    );
    expect(mgrPerm.status).toBe(403);
    const mgrRole = await req(
      'PATCH',
      `/vendors/${vendorA}/team/${memberRowId.target}`,
      mgr.token,
      { role: 'supervisor' },
    );
    expect([200, 201]).toContain(mgrRole.status);
    // Viewer is read-only.
    const viewerEdit = await req(
      'PATCH',
      `/vendors/${vendorA}/team/${memberRowId.target}`,
      viewer.token,
      { role: 'staff' },
    );
    expect(viewerEdit.status).toBe(403);
    // Granter: grant a code he holds (products.create) -> 200.
    const grantOk = await req(
      'PATCH',
      `/vendors/${vendorA}/team/${memberRowId.target}`,
      granter.token,
      { permissions: ['orders.view', 'products.create'] },
    );
    expect([200, 201]).toContain(grantOk.status);
    // Above ceiling (payments.view not held): 403.
    const grantAbove = await req(
      'PATCH',
      `/vendors/${vendorA}/team/${memberRowId.target}`,
      granter.token,
      { permissions: ['orders.view', 'products.create', 'payments.view'] },
    );
    expect(grantAbove.status).toBe(403);
    // No propagation of team authority itself: 403.
    for (const code of ['vendor_team.manage', 'vendor_team.grant', 'vendor_team.view']) {
      const prop = await req(
        'PATCH',
        `/vendors/${vendorA}/team/${memberRowId.target}`,
        granter.token,
        { permissions: ['orders.view', 'products.create', code] },
      );
      expect(prop.status).toBe(403);
    }
    // Never self, never the activity owner row (owner has no row;
    // self-edit is the reachable case).
    const self = await req(
      'PATCH',
      `/vendors/${vendorA}/team/${memberRowId.granter}`,
      granter.token,
      { permissions: ['vendor_team.manage', 'vendor_team.grant', 'payments.view'] },
    );
    expect(self.status).toBe(403);
    const mgrSelf = await req(
      'PATCH',
      `/vendors/${vendorA}/team/${memberRowId.mgr}`,
      mgr.token,
      { status: 'inactive' },
    );
    expect(mgrSelf.status).toBe(403);
    // Audit + owner notification for the delegated grant.
    const audit = await req('GET', '/admin/audit-log?limit=100', owner);
    expect(audit.status).toBe(200);
    const auditText = JSON.stringify(audit.body);
    expect(auditText).toContain('vendor_team.member_updated');
    const notifs = await req('GET', '/notifications?limit=100', ownerA.token);
    expect(notifs.status).toBe(200);
    expect(JSON.stringify(notifs.body)).toContain('فريق');
  });

  it('decision 4: manager removes a plain member; viewer/plain cannot remove', async () => {
    const viewerRemove = await req(
      'DELETE',
      `/vendors/${vendorA}/team/${memberRowId.plain}`,
      viewer.token,
    );
    expect(viewerRemove.status).toBe(403);
    const mgrRemoveSelf = await req(
      'DELETE',
      `/vendors/${vendorA}/team/${memberRowId.mgr}`,
      mgr.token,
    );
    expect(mgrRemoveSelf.status).toBe(403);
    const removed = await req(
      'DELETE',
      `/vendors/${vendorA}/team/${memberRowId.plain}`,
      mgr.token,
    );
    expect([200, 201]).toContain(removed.status);
    const team = await req('GET', `/vendors/${vendorA}/team`, ownerA.token);
    const rows = team.body as unknown as Array<{ userId: string }>;
    expect(rows.some((r) => r.userId === plain.id)).toBe(false);
  });
});
