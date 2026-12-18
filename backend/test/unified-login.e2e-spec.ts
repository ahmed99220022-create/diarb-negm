// Unified login e2e (HTTP, real API over $API_BASE — same pattern as
// test/app.e2e-spec.ts). The API must be running on a FRESH seeded DB
// (SEED=true); OWNER_PASSWORD + SEED_DEFAULT_PASSWORD are required.
//
// Covers the unified-login contract end to end: the fixture employee
// منى عبد الله signs in via POST /auth/login; an employee created
// with an email signs in via POST /auth/login-email; a terminated
// employee keeps signing in as his other role (vendor / plain
// customer) with employee:null and 403s on employee-only endpoints;
// the non-employee activation gate is unchanged; the owner `admin`
// alias is unchanged; the removed endpoints 404.
import { lettersOnlyName } from './letters-name';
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

function ownerPassword(): string {
  const pw = process.env.OWNER_PASSWORD;
  if (!pw) throw new Error('OWNER_PASSWORD env var is required (R35 D-40)');
  return pw;
}

function seedPassword(): string {
  const pw = process.env.SEED_DEFAULT_PASSWORD;
  if (!pw)
    throw new Error('SEED_DEFAULT_PASSWORD env var is required (R35 D-40)');
  return pw;
}

let seq = 0;
function freshPhone(): string {
  // Unique 11-digit Egyptian mobile per call (same shape as
  // app.e2e-spec.ts freshCustomer).
  return `010${String(Date.now()).slice(-8, -1)}${seq++ % 10}`;
}
function freshEmail(tag: string): string {
  return `unilogin-${tag}-${Date.now()}-${seq++}@example.com`;
}

async function ownerToken(): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone: '01000000000',
    password: ownerPassword(),
  });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token as string;
}

async function mkEmployee(
  admin: string,
  tag: string,
  jobTitle: string,
  email?: string,
) {
  const phone = freshPhone();
  const { status, body } = await req(
    'POST',
    '/admin/employees/with-user',
    admin,
    {
      fullName: lettersOnlyName(`موظف اختبار ${tag}`),
      phone,
      jobTitle,
      ...(email ? { email } : {}),
    },
  );
  expect([200, 201]).toContain(status);
  expect((body.tempPassword as string) || '').toMatch(/^Diarb-Temp-/);
  const employee = body.employee as Record<string, unknown>;
  expect(employee.id).toBeTruthy();
  return {
    phone,
    temp: body.tempPassword as string,
    employeeId: employee.id as string,
  };
}

describe('unified login — one login for everyone', () => {
  let admin = '';

  beforeAll(async () => {
    admin = await ownerToken();
  });

  it('fixture employee منى عبد الله (01000000200) signs in via POST /auth/login with the seed password', async () => {
    const { status, body } = await req('POST', '/auth/login', undefined, {
      phone: '01000000200',
      password: seedPassword(),
    });
    expect([200, 201]).toContain(status);
    expect(body.token).toBeTruthy();
    expect(body.role).toBe('customer');
    expect(body.mustChangePassword).toBe(false);
    const emp = body.employee as Record<string, unknown> | null;
    expect(emp).toBeTruthy();
    expect(emp!.jobTitle).toBe('موظفة');
    expect(emp!.accountStatus).toBe('active');
    const me = await req('GET', '/auth/me', body.token as string);
    expect(me.status).toBe(200);
    expect((me.body.employee as Record<string, unknown>).id).toBe(emp!.id);
  });

  it('employee created WITH an email signs in via POST /auth/login-email (never email-activated)', async () => {
    const email = freshEmail('mail');
    const { phone, temp, employeeId } = await mkEmployee(
      admin,
      'بريد',
      'محاسب',
      email,
    );
    const { status, body } = await req('POST', '/auth/login-email', undefined, {
      email,
      password: temp,
    });
    expect([200, 201]).toContain(status);
    expect(body.token).toBeTruthy();
    expect(body.mustChangePassword).toBe(true);
    const emp = body.employee as Record<string, unknown> | null;
    expect(emp).toBeTruthy();
    expect(emp!.id).toBe(employeeId);
    expect(emp!.jobTitle).toBe('محاسب');
    // Same account, same temp password, phone path — one login for everyone.
    const byPhone = await req('POST', '/auth/login', undefined, {
      phone,
      password: temp,
    });
    expect([200, 201]).toContain(byPhone.status);
    expect((byPhone.body.employee as Record<string, unknown> | null)?.id).toBe(
      employeeId,
    );
  });

  it('terminated employee still signs in as a plain customer — employee:null, employee-only endpoints 403', async () => {
    const { phone, temp, employeeId } = await mkEmployee(
      admin,
      'إنهاء',
      'كاشير',
    );
    const term = await req('PATCH', `/admin/employees/${employeeId}`, admin, {
      accountStatus: 'terminated',
    });
    expect(term.status).toBe(200);
    expect(term.body.accountStatus).toBe('terminated');
    const { status, body } = await req('POST', '/auth/login', undefined, {
      phone,
      password: temp,
    });
    expect([200, 201]).toContain(status);
    expect(body.token).toBeTruthy();
    expect(body.employee).toBeNull();
    expect(body.role).toBe('customer');
    expect(body.mustChangePassword).toBe(true);
    // The underlying account is still his: change the temp password,
    // then the session is a plain-customer one.
    const ch = await req(
      'POST',
      '/auth/change-password',
      body.token as string,
      {
        currentPassword: temp,
        newPassword: 'TermCust123',
      },
    );
    expect([200, 201]).toContain(ch.status);
    const re = await req('POST', '/auth/login', undefined, {
      phone,
      password: 'TermCust123',
    });
    expect([200, 201]).toContain(re.status);
    expect(re.body.employee).toBeNull();
    expect(re.body.mustChangePassword).toBe(false);
    const me = await req('GET', '/auth/me', re.body.token as string);
    expect(me.status).toBe(200);
    expect(me.body.employee).toBeNull();
    const emps = await req('GET', '/admin/employees', re.body.token as string);
    expect(emps.status).toBe(403);
  });

  it('terminating an employee auto-revokes his directly assigned custom role (role-audit fix)', async () => {
    const { phone, temp, employeeId } = await mkEmployee(
      admin,
      'إلغاء-دور',
      'محاسب',
    );
    const findByPhone = async () => {
      const users = await req('GET', '/admin/users', admin);
      expect(users.status).toBe(200);
      return ((users.body as unknown as Record<string, unknown>[]) ?? []).find(
        (u) => u.phone === phone,
      ) as Record<string, unknown> | undefined;
    };
    const row = await findByPhone();
    expect(row?.id).toBeTruthy();
    const userId = row!.id as string;
    // Assign the accountant role (matrix: all المدفوعات unchecked, admin.reports held).
    const asg = await req('POST', `/admin/users/${userId}/assign-role`, admin, {
      customRoleId: 'role-accountant',
    });
    expect([200, 201]).toContain(asg.status);
    expect(asg.body.customRoleId).toBeTruthy();
    expect(asg.body.customRoleName).toBe('role-accountant');
    // The employee signs in (temp password), changes it, then the
    // accountant-only endpoint answers: the role is live before termination.
    const login = await req('POST', '/auth/login', undefined, {
      phone,
      password: temp,
    });
    expect([200, 201]).toContain(login.status);
    const ch = await req(
      'POST',
      '/auth/change-password',
      login.body.token as string,
      {
        currentPassword: temp,
        newPassword: 'RoleRevoke123',
      },
    );
    expect([200, 201]).toContain(ch.status);
    const relogin = await req('POST', '/auth/login', undefined, {
      phone,
      password: 'RoleRevoke123',
    });
    expect([200, 201]).toContain(relogin.status);
    const tok = relogin.body.token as string;
    const duesBefore = await req('GET', '/admin/reports/dues', tok);
    expect(duesBefore.status).toBe(200);
    // Terminate the employee record.
    const term = await req('PATCH', `/admin/employees/${employeeId}`, admin, {
      accountStatus: 'terminated',
    });
    expect(term.status).toBe(200);
    expect(term.body.accountStatus).toBe('terminated');
    // The role is gone from the directory, and termination revokes
    // ALL sessions at once (2026-12-15): the same token is dead
    // (401), not merely powerless (403).
    const rowAfter = await findByPhone();
    expect(rowAfter?.customRoleId).toBeNull();
    const duesAfter = await req('GET', '/admin/reports/dues', tok);
    expect(duesAfter.status).toBe(401);
    // The account itself still signs in as a plain customer.
    const again = await req('POST', '/auth/login', undefined, {
      phone,
      password: 'RoleRevoke123',
    });
    expect([200, 201]).toContain(again.status);
    expect(again.body.employee).toBeNull();
    expect(again.body.role).toBe('customer');
  }, 60000);

  it('suspended employee loses his custom role powers until re-activation (role-audit fix)', async () => {
    const { phone, temp, employeeId } = await mkEmployee(
      admin,
      'إيقاف-دور',
      'محاسب',
    );
    const findByPhone = async () => {
      const users = await req('GET', '/admin/users', admin);
      expect(users.status).toBe(200);
      return ((users.body as unknown as Record<string, unknown>[]) ?? []).find(
        (u) => u.phone === phone,
      ) as Record<string, unknown> | undefined;
    };
    const row = await findByPhone();
    expect(row?.id).toBeTruthy();
    const userId = row!.id as string;
    const asg = await req('POST', `/admin/users/${userId}/assign-role`, admin, {
      customRoleId: 'role-accountant',
    });
    expect([200, 201]).toContain(asg.status);
    expect(asg.body.customRoleId).toBeTruthy();
    const login = await req('POST', '/auth/login', undefined, {
      phone,
      password: temp,
    });
    expect([200, 201]).toContain(login.status);
    const ch = await req(
      'POST',
      '/auth/change-password',
      login.body.token as string,
      {
        currentPassword: temp,
        newPassword: 'RoleSusp123',
      },
    );
    expect([200, 201]).toContain(ch.status);
    const relogin = await req('POST', '/auth/login', undefined, {
      phone,
      password: 'RoleSusp123',
    });
    expect([200, 201]).toContain(relogin.status);
    const tok = relogin.body.token as string;
    expect((await req('GET', '/admin/reports/dues', tok)).status).toBe(200);
    // Suspend: the role stays assigned in the directory, and all
    // sessions are revoked at once (2026-12-15) — same token 401.
    const susp = await req('PATCH', `/admin/employees/${employeeId}`, admin, {
      accountStatus: 'suspended',
    });
    expect(susp.status).toBe(200);
    expect(susp.body.accountStatus).toBe('suspended');
    expect((await findByPhone())?.customRoleId).toBeTruthy();
    expect((await req('GET', '/admin/reports/dues', tok)).status).toBe(401);
    // Re-activate: old sessions stay dead; a fresh login gets the
    // same role's powers back with no re-assignment.
    const react = await req('PATCH', `/admin/employees/${employeeId}`, admin, {
      accountStatus: 'active',
    });
    expect(react.status).toBe(200);
    expect((await req('GET', '/admin/reports/dues', tok)).status).toBe(401);
    const relogin2 = await req('POST', '/auth/login', undefined, {
      phone,
      password: 'RoleSusp123',
    });
    expect([200, 201]).toContain(relogin2.status);
    expect(
      (await req('GET', '/admin/reports/dues', relogin2.body.token as string))
        .status,
    ).toBe(200);
  }, 60000);

  it('terminated employee who is ALSO a vendor keeps the vendor session — employee:null, vendorId kept', async () => {
    const { phone, temp, employeeId } = await mkEmployee(
      admin,
      'بائع',
      'كاشير',
    );
    const ch = await req('POST', '/auth/login', undefined, {
      phone,
      password: temp,
    });
    expect([200, 201]).toContain(ch.status);
    const pw = await req(
      'POST',
      '/auth/change-password',
      ch.body.token as string,
      {
        currentPassword: temp,
        newPassword: 'VendEmp123',
      },
    );
    expect([200, 201]).toContain(pw.status);
    const login2 = await req('POST', '/auth/login', undefined, {
      phone,
      password: 'VendEmp123',
    });
    const tok = login2.body.token as string;
    const cats = await req('GET', '/categories');
    expect(cats.status).toBe(200);
    const catId = (cats.body as unknown as Record<string, unknown>[])[0]
      .id as string;
    const v = await req('POST', '/vendors', tok, {
      nameAr: `نشاط موظف منتهٍ ${Date.now()}`,
      categoryId: catId,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(v.status);
    const vendorId = v.body.id as string;
    const appr = await req('PATCH', `/vendors/${vendorId}/status`, admin, {
      status: 'approved',
    });
    expect(appr.status).toBe(200);
    const meBefore = await req('GET', '/auth/me', tok);
    expect((meBefore.body.employee as Record<string, unknown> | null)?.id).toBe(
      employeeId,
    );
    expect(meBefore.body.vendorId).toBe(vendorId);
    expect(meBefore.body.role).toBe('vendor');
    const term = await req('PATCH', `/admin/employees/${employeeId}`, admin, {
      accountStatus: 'terminated',
    });
    expect(term.status).toBe(200);
    const re = await req('POST', '/auth/login', undefined, {
      phone,
      password: 'VendEmp123',
    });
    expect([200, 201]).toContain(re.status);
    expect(re.body.employee).toBeNull();
    expect(re.body.role).toBe('vendor');
    expect(re.body.vendorId).toBe(vendorId);
    const own = await req(
      'GET',
      `/vendors/${vendorId}`,
      re.body.token as string,
    );
    expect(own.status).toBe(200);
    const emps = await req('GET', '/admin/employees', re.body.token as string);
    expect(emps.status).toBe(403);
  });

  it('non-employee activation gate is unchanged: unverified customer still 401s on /auth/login', async () => {
    const phone = freshPhone();
    const reg = await req('POST', '/auth/register', undefined, {
      phone,
      password: 'TestPass2026!',
      fullName: 'عميل غير مفعل اختبار عام',
    });
    expect(reg.status).toBe(201);
    const { status } = await req('POST', '/auth/login', undefined, {
      phone,
      password: 'TestPass2026!',
    });
    expect(status).toBe(401);
  });

  it('owner `admin` alias on /auth/login-email is unchanged', async () => {
    const { status, body } = await req('POST', '/auth/login-email', undefined, {
      email: 'admin',
      password: ownerPassword(),
    });
    expect([200, 201]).toContain(status);
    expect(body.role).toBe('admin');
    expect(body.token).toBeTruthy();
  });

  it('removed endpoints 404: GET /auth/employees and POST /auth/employee-login', async () => {
    const pub = await req('GET', '/auth/employees');
    expect(pub.status).toBe(404);
    const elog = await req('POST', '/auth/employee-login', undefined, {
      employeeId: '00000000-0000-4000-8000-000000000000',
      password: 'x',
    });
    expect(elog.status).toBe(404);
  });
});
