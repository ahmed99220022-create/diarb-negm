// rbac-escalation e2e (HTTP over $API_BASE, fresh seeded DB — same
// pattern as test/security-finish.e2e-spec.ts). Pins the hierarchy
// ceiling on delegated powers (audit 2026-12-11):
//  1. admin.users staff must NOT reset/suspend/edit the platform
//     owner, his own manager, or a higher-privilege staff account.
//     Credential issuance itself is platform-owner ONLY (temppass-
//     idor 2026-12-22, م4 current design): a granted admin.users
//     cannot reset even a plain customer.
//  2. employees.manage staff must NOT reset a higher-privilege
//     employee, and must NOT rewrite managerId (hierarchy escape:
//     clear own manager, then reset the ex-manager) — and cannot
//     issue a temp password even for a plain non-manager employee
//     (owner-only issuance, same rule).
//  3. OptionalJwtGuard must treat a revoked (logout/tokenVersion),
//     suspended, or must-change-password token as a GUEST on public
//     reads (seeker phone numbers are registered-only).

/**
 * Shape of the JSON objects this suite reads from the API: every field
 * the suite touches, typed as the suite uses it. List endpoints return
 * ApiBody[] (cast at the call site); nested objects reuse this shape.
 */
interface ApiBody {
  [key: string]: unknown;
  code: string;
  employee: ApiBody;
  employeeId: string;
  id: string;
  jobTitle: string;
  length: number;
  managerEmployeeId: string;
  perms: string[];
  phone: string | null;
  role: string;
  specialization: string;
  status: string;
  tempPassword: string;
  token: string;
  userId: string;
}
const BASE = process.env.API_BASE || 'http://localhost:3000';
jest.setTimeout(120000);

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
  const body = (await res.json().catch(() => ({}))) as ApiBody;
  return { status: res.status, body };
}
let seq = 0;
const freshPhone = () => `011${String(Date.now()).slice(-7)}${seq++ % 10}`;
const PW = 'RbacPass2026!';

async function ownerToken(): Promise<string> {
  const r = await req('POST', '/auth/login', undefined, {
    phone: '01000000000',
    password: process.env.OWNER_PASSWORD,
  });
  expect([200, 201]).toContain(r.status);
  return r.body.token;
}
async function loginPhone(phone: string, password: string) {
  return req('POST', '/auth/login', undefined, { phone, password });
}
async function freshCustomer() {
  const phone = freshPhone();
  const r = await req('POST', '/auth/register', undefined, {
    phone,
    password: PW,
    fullName: 'عميل اختبار تصعيد صلاحيات',
  });
  expect(r.status).toBe(201);
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: r.body.code,
  });
  expect([200, 201]).toContain(v.status);
  return { id: r.body.id, phone, token: v.body.token };
}
/** Owner creates an employee (optionally under a manager + with a
 *  custom role) and returns a usable session for him. */
async function makeStaff(
  opts: {
    perms?: string[];
    managerEmployeeId?: string;
    jobTitle?: string;
  } = {},
) {
  const owner = await ownerToken();
  const phone = freshPhone();
  const created = await req('POST', '/admin/employees/with-user', owner, {
    phone,
    fullName: 'موظف اختبار تصعيد صلاحيات',
    jobTitle: opts.jobTitle ?? 'موظف اختبار',
    ...(opts.managerEmployeeId ? { managerId: opts.managerEmployeeId } : {}),
  });
  expect(created.status).toBe(201);
  const employeeId = created.body.employee.id;
  const userId = created.body.employee.userId ?? created.body.userId;
  if (opts.perms?.length) {
    const role = await req('POST', '/admin/roles', owner, {
      name: `rbac-esc-${Date.now()}-${seq++}`,
      description: 'rbac escalation probe',
      permissions: opts.perms,
    });
    expect([200, 201]).toContain(role.status);
    const asg = await req('POST', `/admin/users/${userId}/assign-role`, owner, {
      customRoleId: role.body.id,
    });
    expect([200, 201]).toContain(asg.status);
  }
  const temp = created.body.tempPassword;
  const login = await loginPhone(phone, temp);
  expect([200, 201]).toContain(login.status);
  const changed = await req('POST', '/auth/change-password', login.body.token, {
    currentPassword: temp,
    newPassword: PW,
  });
  expect([200, 201]).toContain(changed.status);
  const relogin = await loginPhone(phone, PW);
  expect([200, 201]).toContain(relogin.status);
  return { employeeId, userId, phone, token: relogin.body.token };
}

describe('rbac-escalation: delegated powers stop at the hierarchy ceiling', () => {
  it('admin.users staff cannot reset/suspend/edit a higher-privilege staff account', async () => {
    const actor = await makeStaff({ perms: ['admin.users'] });
    const higher = await makeStaff({
      perms: ['admin.roles', 'employees.manage', 'admin.config'],
    });
    const reset = await req(
      'POST',
      `/admin/users/${higher.userId}/reset-password`,
      actor.token,
      {},
    );
    expect(reset.status).toBe(403);
    expect(reset.body.tempPassword).toBeFalsy();
    const suspend = await req(
      'PATCH',
      `/admin/users/${higher.userId}/status`,
      actor.token,
      { status: 'suspended' },
    );
    expect(suspend.status).toBe(403);
    const edit = await req(
      'PATCH',
      `/admin/users/${higher.userId}`,
      actor.token,
      { phone: freshPhone() },
    );
    expect(edit.status).toBe(403);
    // The higher account is untouched: still signs in with his password.
    expect([200, 201]).toContain((await loginPhone(higher.phone, PW)).status);
  });

  it('admin.users staff cannot suspend/edit/reset his own manager', async () => {
    const manager = await makeStaff({ jobTitle: 'مدير اختبار' });
    const actor = await makeStaff({
      perms: ['admin.users', 'employees.manage'],
      managerEmployeeId: manager.employeeId,
    });
    expect(
      (
        await req(
          'PATCH',
          `/admin/users/${manager.userId}/status`,
          actor.token,
          { status: 'suspended' },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await req('PATCH', `/admin/users/${manager.userId}`, actor.token, {
          phone: freshPhone(),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await req('PATCH', `/admin/users/${manager.userId}`, actor.token, {
          email: `mgr-${Date.now()}@example.com`,
        })
      ).status,
    ).toBe(403);
    const reset = await req(
      'POST',
      `/admin/users/${manager.userId}/reset-password`,
      actor.token,
      {},
    );
    expect(reset.status).toBe(403);
    expect(reset.body.tempPassword).toBeFalsy();
    expect([200, 201]).toContain((await loginPhone(manager.phone, PW)).status);
  });

  it('owner-only issuance: admin.users staff cannot reset even a plain customer', async () => {
    const actor = await makeStaff({ perms: ['admin.users'] });
    const customer = await freshCustomer();
    const reset = await req(
      'POST',
      `/admin/users/${customer.id}/reset-password`,
      actor.token,
      {},
    );
    expect(reset.status).toBe(403);
    expect(reset.body.tempPassword).toBeFalsy();
    expect([200, 201]).toContain((await loginPhone(customer.phone, PW)).status);
  });

  it('employees.manage staff cannot reset a higher-privilege employee (temp + set)', async () => {
    const hr = await makeStaff({ perms: ['employees.manage'] });
    const higher = await makeStaff({ perms: ['admin.config', 'admin.roles'] });
    const temp = await req(
      'POST',
      `/admin/employees/${higher.employeeId}/temp-password`,
      hr.token,
      {},
    );
    expect(temp.status).toBe(403);
    expect(temp.body.tempPassword).toBeFalsy();
    const set = await req(
      'POST',
      `/admin/employees/${higher.employeeId}/reset-password`,
      hr.token,
      {
        newPassword: 'TakenOver2026!',
      },
    );
    expect(set.status).toBe(403);
    expect([200, 201]).toContain((await loginPhone(higher.phone, PW)).status);
  });

  it('owner-only issuance: employees.manage staff cannot reset even a plain employee', async () => {
    const hr = await makeStaff({ perms: ['employees.manage'] });
    const plain = await makeStaff({ jobTitle: 'موظف عادي اختبار' });
    const temp = await req(
      'POST',
      `/admin/employees/${plain.employeeId}/temp-password`,
      hr.token,
      {},
    );
    expect(temp.status).toBe(403);
    expect(temp.body.tempPassword).toBeFalsy();
    expect([200, 201]).toContain((await loginPhone(plain.phone, PW)).status);
  });

  it('managerId escape closed: staff cannot clear own manager or rewrite the hierarchy', async () => {
    const manager = await makeStaff({ jobTitle: 'مدير اختبار هروب' });
    const actor = await makeStaff({
      perms: ['employees.manage'],
      managerEmployeeId: manager.employeeId,
    });
    // Clear own manager -> would make isManagerOf false, then reset him.
    const clear = await req(
      'PATCH',
      `/admin/employees/${actor.employeeId}`,
      actor.token,
      { managerId: null },
    );
    expect(clear.status).toBe(403);
    // Move the manager under the actor / detach the manager record.
    const moveMgr = await req(
      'PATCH',
      `/admin/employees/${manager.employeeId}`,
      actor.token,
      {
        managerId: actor.employeeId,
      },
    );
    expect(moveMgr.status).toBe(403);
    // The chain still holds: resetting the manager stays forbidden.
    const reset = await req(
      'POST',
      `/admin/employees/${manager.employeeId}/temp-password`,
      actor.token,
      {},
    );
    expect(reset.status).toBe(403);
    expect([200, 201]).toContain((await loginPhone(manager.phone, PW)).status);
    // Owner CAN still reorganise the hierarchy.
    const owner = await ownerToken();
    const byOwner = await req(
      'PATCH',
      `/admin/employees/${actor.employeeId}`,
      owner,
      { managerId: null },
    );
    expect([200, 201]).toContain(byOwner.status);
    // Hierarchy cycles are refused even for the owner.
    const mgrUnderActor = await req(
      'PATCH',
      `/admin/employees/${manager.employeeId}`,
      owner,
      {
        managerId: actor.employeeId,
      },
    );
    expect([200, 201]).toContain(mgrUnderActor.status);
    const cycle = await req(
      'PATCH',
      `/admin/employees/${actor.employeeId}`,
      owner,
      {
        managerId: manager.employeeId,
      },
    );
    expect(cycle.status).toBe(400);
  });

  it('OptionalJwtGuard: revoked/suspended/must-change tokens read as guests (seeker phone hidden)', async () => {
    const seekerOwner = await freshCustomer();
    const spec = `rbac-esc-${Date.now()}`;
    const created = await req('POST', '/jobs/seekers', seekerOwner.token, {
      name: 'باحث اختبار تصعيد',
      specialization: spec,
      phone: seekerOwner.phone,
      area: 'ديرب نجم',
    });
    expect([200, 201]).toContain(created.status);
    const phoneFor = async (token?: string) => {
      const list = await req(
        'GET',
        `/jobs/seekers?specialization=${encodeURIComponent(spec)}`,
        token,
      );
      expect(list.status).toBe(200);
      const row = (list.body as unknown as ApiBody[]).find(
        (s) => s.specialization === spec,
      )!;
      expect(row).toBeTruthy();
      return row.phone;
    };
    // Guest: hidden. Registered: visible.
    expect(await phoneFor()).toBeNull();
    const reader = await freshCustomer();
    expect(await phoneFor(reader.token)).toBe(seekerOwner.phone);
    // Revoked by logout (tokenVersion bump): same token -> guest.
    const out = await req('POST', '/auth/logout', reader.token, {});
    expect([200, 201]).toContain(out.status);
    expect(await phoneFor(reader.token)).toBeNull();
    // Suspended account: token issued while active -> guest.
    const suspended = await freshCustomer();
    expect(await phoneFor(suspended.token)).toBe(seekerOwner.phone);
    const owner = await ownerToken();
    const susp = await req(
      'PATCH',
      `/admin/users/${suspended.id}/status`,
      owner,
      { status: 'suspended' },
    );
    expect([200, 201]).toContain(susp.status);
    expect(await phoneFor(suspended.token)).toBeNull();
    // Must-change-password temp token -> guest.
    const empPhone = freshPhone();
    const emp = await req('POST', '/admin/employees/with-user', owner, {
      phone: empPhone,
      fullName: 'موظف كلمة مؤقتة اختبار',
      jobTitle: 'موظف اختبار',
    });
    expect(emp.status).toBe(201);
    const tempLogin = await loginPhone(empPhone, emp.body.tempPassword);
    expect([200, 201]).toContain(tempLogin.status);
    expect(await phoneFor(tempLogin.body.token)).toBeNull();
  });

  // LAST: pre-fix this reset the owner's password and locked the suite out.
  it('CRITICAL: admin.users staff cannot reset the platform owner password', async () => {
    const actor = await makeStaff({
      perms: ['admin.users', 'employees.manage'],
    });
    const owner = await ownerToken();
    const users = await req('GET', '/admin/users', owner);
    expect(users.status).toBe(200);
    const ownerRow = (users.body as unknown as ApiBody[]).find(
      (u) => u.role === 'admin',
    )!;
    expect(ownerRow?.id).toBeTruthy();
    const reset = await req(
      'POST',
      `/admin/users/${ownerRow.id}/reset-password`,
      actor.token,
      {},
    );
    expect(reset.status).toBe(403);
    expect(reset.body.tempPassword).toBeFalsy();
    // Owner still signs in with his real password.
    await ownerToken();
  });
});
