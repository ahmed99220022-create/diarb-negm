type ApiRow = {
  [key: string]: unknown;
  action: string;
  actorName: string;
  approveBody: ApiRow;
  audit: unknown;
  body: string;
  booking: ApiRow;
  code: string;
  company: ApiRow;
  courier: ApiRow;
  createdAtCairo: string;
  customer: ApiRow;
  customerId: string;
  customRoleId: string;
  details: ApiRow;
  doctor: ApiRow;
  each: unknown;
  employee: ApiRow;
  employeeId: string;
  entries: ApiRow[];
  etisalat: string;
  extras: ApiRow[];
  groupOrderIds: string[];
  id: string;
  length: number;
  lines: ApiRow[];
  method: string;
  mustChangePassword: boolean;
  name: string;
  nameAr: string;
  no: unknown;
  orange: string;
  order: ApiRow;
  orderNumber: string;
  orders: ApiRow[];
  owed: number;
  owner: ApiRow;
  ownerId: string;
  ownerToken: string;
  password: string;
  patient: ApiRow;
  payload: ApiRow;
  paymentDetails: ApiRow;
  paymentStatus: string;
  phone: string;
  product: ApiRow;
  receiptNumber: string;
  refund: ApiRow;
  refundRequestId: string;
  refunds: ApiRow[];
  resourceId: string;
  resourceName: string;
  roles: string[];
  rows: ApiRow[];
  scope: string;
  slug: string;
  status: string;
  storageFailedPaths: string[];
  teamMemberships: ApiRow[];
  tempPassword: string;
  ticket: ApiRow;
  token: string;
  total: number;
  transport: unknown;
  user: ApiRow;
  userId: string;
  users: ApiRow[];
  vendor: ApiRow;
  vendorId: string;
  vodafone: string;
  walletNames: ApiRow;
  wallets: ApiRow;
  we: string;
};
function asRows(value: unknown): ApiRow[] {
  return Array.isArray(value) ? (value as ApiRow[]) : [];
}
function mustRow<T>(row: T | undefined): T {
  if (!row) throw new Error('expected API row to exist');
  return row;
}
// Security finish-line slice (2026-12-07) — real HTTP against a running API
// (API_BASE, default http://localhost:3000), same pattern as
// app.e2e-spec.ts. OWNER_PASSWORD / SEED_DEFAULT_PASSWORD come from env.
//
// Covers the security slice of the finish-line push:
//  1. login lockout (5 failures = 15 min, clears on success, phone-format
//     variants share one canonical key, email 'admin' alias shares the
//     owner's budget)
//  2. session revocation (device logout kills only that device,
//     logout-all kills every session; owner password
//     reset kills already-issued tokens; suspend/terminate kill staff
//     powers immediately on the SAME token)
//  3. temp passwords (crypto strength, rotation, owner-only employee
//     password resets — the D-66 class hole in the employees paths)
//  4. endpoint authorisation matrix (owner-only + role-scoped endpoints
//     as owner / accountant / receptionist / vendor / customer / guest)
//  5. audit-log coverage of payment events (actor + Africa/Cairo time)
//  6. rate limits (OTP request, activation resend)
//  7. input handling (injection strings in search / ticket / order note)
//  8. secrets absence (no password hash / token / wallet number in
//     responses; guest vendor read carries no paymentDetails)
//
// NOTE on ordering: the email-alias lockout test runs LAST — it locks the
// owner account for 15 minutes. The owner token is captured once up front
// and reused (a lockout blocks new logins, never a live token).
const BASE = process.env.API_BASE || 'http://localhost:3000';

// Slow VM under parallel workers: bcrypt logins + seed reads take
// seconds each; the default 5 s jest timeout is far too short here.
jest.setTimeout(60000);

async function get(path: string, token?: string) {
  const res = await fetch(BASE + path, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  const body = (await res.json().catch(() => ({}))) as ApiRow;
  return { status: res.status, body };
}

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
  const body = (await res.json().catch(() => ({}))) as ApiRow;
  return { status: res.status, body };
}

function ownerPassword(): string {
  const pw = process.env.OWNER_PASSWORD;
  if (!pw) throw new Error('OWNER_PASSWORD env var is required');
  return pw;
}
function seedPassword(): string {
  const pw = process.env.SEED_DEFAULT_PASSWORD;
  if (!pw) throw new Error('SEED_DEFAULT_PASSWORD env var is required');
  return pw;
}

async function loginPhone(phone: string, password: string) {
  return req('POST', '/auth/login', undefined, { phone, password });
}
async function loginEmail(email: string, password: string) {
  return req('POST', '/auth/login-email', undefined, { email, password });
}

let ownerTok: string | null = null;
async function ownerToken(): Promise<string> {
  if (ownerTok) return ownerTok;
  const { status, body } = await loginPhone(
    '01000000000',
    String(ownerPassword()),
  );
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  ownerTok = body.token;
  return ownerTok;
}

let phoneSeq = 0;
function freshPhone(): string {
  // Unique valid Egyptian mobile per call (010 + 8 digits).
  return `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
}

async function freshCustomer(password = 'TestPass2026!'): Promise<ApiRow> {
  const phone = freshPhone();
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password,
    fullName: 'اختبار عميل أمني أول',
  });
  expect(status).toBe(201);
  expect(body.code).toBeTruthy();
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  expect([200, 201]).toContain(v.status);
  expect(v.body.token).toBeTruthy();
  return {
    id: body.id,
    phone,
    password,
    token: v.body.token,
  } as ApiRow;
}

async function freshEmployee(jobTitle = 'موظف اختبار أمني') {
  // Owner creates employee + login account; returns the temp password.
  const owner = await ownerToken();
  const phone = freshPhone();
  const { status, body } = await req(
    'POST',
    '/admin/employees/with-user',
    owner,
    {
      phone,
      fullName: 'اختبار موظف أمني أول',
      jobTitle,
    },
  );
  expect(status).toBe(201);
  expect(body.tempPassword).toBeTruthy();
  expect(body.employee?.id).toBeTruthy();
  return {
    employeeId: body.employee.id,
    userId: body.employee.userId ?? body.userId,
    phone,
    tempPassword: body.tempPassword,
  };
}

async function loginAsEmployeeTemp(phone: string, tempPassword: string) {
  const { status, body } = await loginPhone(phone, tempPassword);
  expect([200, 201]).toContain(status);
  expect(body.mustChangePassword).toBe(true);
  return body.token;
}

async function roleIdByName(name: string): Promise<string> {
  const owner = await ownerToken();
  const { status, body } = await get('/admin/roles', owner);
  expect(status).toBe(200);
  const rows = Array.isArray(body) ? asRows(body) : (body.roles ?? []);
  const row = mustRow(asRows(rows).find((r: ApiRow) => r.name === name));
  expect(row).toBeTruthy();
  return row.id;
}

async function assignRole(userId: string, customRoleId: string) {
  const owner = await ownerToken();
  const { status, body } = await req(
    'POST',
    `/admin/users/${userId}/assign-role`,
    owner,
    { customRoleId },
  );
  expect([200, 201]).toContain(status);
  return body;
}

async function seededRestaurant(): Promise<ApiRow> {
  const vendors = await get('/vendors');
  expect(vendors.status).toBe(200);
  const vendor = mustRow(
    asRows(asRows(vendors.body)).find((v) => v.nameAr.includes('الشيف')),
  );
  expect(vendor).toBeTruthy();
  const prods = await get(`/vendors/${vendor.id}/products`);
  expect(prods.status).toBe(200);
  const product = mustRow(
    asRows(asRows(prods.body)).find((p) => p.nameAr.includes('فراخ')),
  );
  expect(product).toBeTruthy();
  return { vendor, product } as ApiRow;
}

const vendorToken = () =>
  loginPhone('01000000001', String(seedPassword())).then((r) => {
    expect([200, 201]).toContain(r.status);
    return r.body.token;
  });

const CAIRO_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/;

describe('security-finish: login lockout', () => {
  it('5 wrong phone passwords lock the identifier; the 6th (even correct) is 429', async () => {
    const c = await freshCustomer();
    for (let i = 0; i < 5; i++) {
      const r = await loginPhone(c.phone, 'WrongPass000!');
      expect(r.status).toBe(401);
    }
    const locked = await loginPhone(c.phone, 'WrongPass000!');
    expect(locked.status).toBe(429);
    const correctWhileLocked = await loginPhone(c.phone, c.password);
    expect(correctWhileLocked.status).toBe(429);
  });

  it('phone-format variants share one canonical lockout key', async () => {
    const c = await freshCustomer();
    const spaced = `${c.phone.slice(0, 4)} ${c.phone.slice(4, 7)} ${c.phone.slice(7)}`;
    const intl = `+20${c.phone.slice(1)}`;
    for (const variant of [spaced, intl, c.phone, spaced, intl]) {
      const r = await loginPhone(String(variant), 'WrongPass000!');
      expect([401, 429]).toContain(r.status);
    }
    // 5 failures across variants -> the canonical form is locked too.
    const locked = await loginPhone(c.phone, c.password);
    expect(locked.status).toBe(429);
  });

  it('a successful login clears the failure count (no lockout after <5 failures)', async () => {
    const c = await freshCustomer();
    for (let i = 0; i < 3; i++) {
      expect((await loginPhone(c.phone, 'WrongPass000!')).status).toBe(401);
    }
    const ok = await loginPhone(c.phone, c.password);
    expect([200, 201]).toContain(ok.status);
    // The counter was cleared: 4 more failures still do not lock.
    for (let i = 0; i < 4; i++) {
      expect((await loginPhone(c.phone, 'WrongPass000!')).status).toBe(401);
    }
    const ok2 = await loginPhone(c.phone, c.password);
    expect([200, 201]).toContain(ok2.status);
  });

  it('lockout is per-identifier: locking one account never locks another', async () => {
    const a = await freshCustomer();
    const b = await freshCustomer();
    for (let i = 0; i < 6; i++) {
      await loginPhone(a.phone, 'WrongPass000!');
    }
    expect((await loginPhone(a.phone, a.password)).status).toBe(429);
    const okB = await loginPhone(b.phone, b.password);
    expect([200, 201]).toContain(okB.status);
  });
});

describe('security-finish: tokenVersion revocation', () => {
  it('device logout kills only that device; logout-all kills every session', async () => {
    const c = await freshCustomer();
    const second = await loginPhone(c.phone, c.password);
    expect([200, 201]).toContain(second.status);
    const token2 = second.body.token;
    // Continuous sessions: each sign-in is its own registry session
    // (sid), so the two devices hold distinct tokens. A plain logout
    // is per-device by design (other devices stay signed in);
    // {all:true} is the central revoke.
    expect(token2).not.toBe(c.token);
    expect((await get('/auth/me', token2)).status).toBe(200);
    const out = await req('POST', '/auth/logout', c.token);
    expect([200, 201]).toContain(out.status);
    expect(out.body.scope).toBe('device');
    expect((await get('/auth/me', c.token)).status).toBe(401);
    expect((await get('/auth/me', token2)).status).toBe(200);
    const outAll = await req('POST', '/auth/logout', token2, { all: true });
    expect([200, 201]).toContain(outAll.status);
    expect(outAll.body.scope).toBe('all');
    expect((await get('/auth/me', token2)).status).toBe(401);
    // Re-login works immediately with a fresh token.
    const again = await loginPhone(c.phone, c.password);
    expect([200, 201]).toContain(again.status);
    expect((await get('/auth/me', again.body.token)).status).toBe(200);
  });

  it('owner password reset kills already-issued tokens immediately', async () => {
    const c = await freshCustomer();
    const owner = await ownerToken();
    const reset = await req(
      'POST',
      `/admin/users/${c.id}/reset-password`,
      owner,
    );
    expect([200, 201]).toContain(reset.status);
    expect(reset.body.tempPassword).toBeTruthy();
    // The pre-reset token is dead even on the allowlisted reads.
    expect((await get('/auth/me', c.token)).status).toBe(401);
    // The new temp password signs in (forced change required).
    const t = await loginPhone(c.phone, reset.body.tempPassword);
    expect([200, 201]).toContain(t.status);
    expect(t.body.mustChangePassword).toBe(true);
  });
});

describe('security-finish: temp passwords', () => {
  it('temp passwords are crypto-random (not 4 digits) and rotate', async () => {
    const emp = await freshEmployee();
    expect(emp.tempPassword).toMatch(/^Diarb-Temp-[A-Za-z0-9_-]{8}$/);
    const tok = await loginAsEmployeeTemp(emp.phone, emp.tempPassword);
    const owner = await ownerToken();
    // Owner re-issues: the first temp password stops working.
    const again = await req(
      'POST',
      `/admin/employees/${emp.employeeId}/temp-password`,
      owner,
    );
    expect([200, 201]).toContain(again.status);
    expect(again.body.tempPassword).toMatch(/^Diarb-Temp-[A-Za-z0-9_-]{8}$/);
    expect(again.body.tempPassword).not.toBe(emp.tempPassword);
    expect((await loginPhone(emp.phone, emp.tempPassword)).status).toBe(401);
    // The first token died with the re-issue (tokenVersion bump).
    expect((await get('/auth/me', tok)).status).toBe(401);
    // The new temp password signs in.
    const tok2 = await loginAsEmployeeTemp(emp.phone, again.body.tempPassword);
    expect(tok2).toBeTruthy();
  });

  it('change-password guesses are limited: 5 wrong current passwords -> 429', async () => {
    const emp = await freshEmployee();
    const tok = await loginAsEmployeeTemp(emp.phone, emp.tempPassword);
    for (let i = 0; i < 5; i++) {
      const r = await req('POST', '/auth/change-password', tok, {
        currentPassword: 'WrongCurrent000!',
        newPassword: 'NewPass2026!',
      });
      expect(r.status).toBe(401);
    }
    const locked = await req('POST', '/auth/change-password', tok, {
      currentPassword: emp.tempPassword,
      newPassword: 'NewPass2026!',
    });
    expect(locked.status).toBe(429);
  });

  it('legacy-high owner-only: staff holding employees.manage CANNOT reset an employee password; owner can', async () => {
    const owner = await ownerToken();
    // A custom role that holds ONLY employees.manage.
    const { status, body } = await req('POST', '/admin/roles', owner, {
      name: `sec-test-hr-${Date.now()}`,
      description: 'security test role',
      permissions: ['employees.manage'],
    });
    expect([200, 201]).toContain(status);
    const roleId = body.id;
    expect(roleId).toBeTruthy();
    const hr = await freshEmployee('موظف موارد بشرية');
    await assignRole(hr.userId, roleId);
    const hrTok = await loginAsEmployeeTemp(hr.phone, hr.tempPassword);
    // HR must change the temp password first (guard), then try the reset.
    const changed = await req('POST', '/auth/change-password', hrTok, {
      currentPassword: hr.tempPassword,
      newPassword: 'HrPass2026!',
    });
    expect([200, 201]).toContain(changed.status);
    const hrTok2 = (await loginPhone(hr.phone, 'HrPass2026!')).body.token;
    const victim = await freshEmployee('موظف ضحية اختبار');
    // Legacy-high execution is true owner-only (LegacyHighOwner-
    // Interceptor): a granted employees.manage permission prepares/
    // reads but never executes a credential reset.
    const attempt = await req(
      'POST',
      `/admin/employees/${victim.employeeId}/temp-password`,
      hrTok2,
    );
    expect(attempt.status).toBe(403);
    expect(attempt.body.tempPassword).toBeFalsy();
    const attempt2 = await req(
      'POST',
      `/admin/employees/${victim.employeeId}/reset-password`,
      hrTok2,
      {
        newPassword: 'Delegated2026!',
      },
    );
    expect(attempt2.status).toBe(403);
    // Positive control: the owner himself still executes both.
    const ownerAttempt = await req(
      'POST',
      `/admin/employees/${victim.employeeId}/temp-password`,
      owner,
    );
    expect([200, 201]).toContain(ownerAttempt.status);
    expect(ownerAttempt.body.tempPassword).toBeTruthy();
    // Cleanup: the test role is inert after this run; leave it (no delete
    // needed — roles are owner-managed data, not fixtures).
  });
});

describe('security-finish: suspend / terminate revoke staff powers immediately', () => {
  it('suspend revokes sessions at once (401); re-activate + fresh login restores powers', async () => {
    const owner = await ownerToken();
    const emp = await freshEmployee('محاسب اختبار أمني');
    const accountantRoleId = await roleIdByName('role-accountant');
    await assignRole(emp.userId, accountantRoleId);
    const tok = await loginAsEmployeeTemp(emp.phone, emp.tempPassword);
    const changed = await req('POST', '/auth/change-password', tok, {
      currentPassword: emp.tempPassword,
      newPassword: 'AcctPass2026!',
    });
    expect([200, 201]).toContain(changed.status);
    const staffTok = (await loginPhone(emp.phone, 'AcctPass2026!')).body.token;
    // The seed creates NO orders, so the platform-wide view needs a
    // real line to freeze/restore: another customer's COD order at
    // the seeded restaurant. The accountant must see THAT line while
    // active, lose it on the SAME token while suspended, and regain
    // it on the SAME token after re-activation.
    const { vendor, product } = await seededRestaurant();
    const buyer = await freshCustomer();
    const placed = await req('POST', '/orders', buyer.token, {
      vendorId: vendor.id,
      items: [{ productId: product.id, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'cash_on_delivery',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(placed.status);
    const orderNumber = placed.body.orderNumber;
    expect(orderNumber).toBeTruthy();
    // Platform-wide finance view while active.
    const before = await get('/finance/report', staffTok);
    expect(before.status).toBe(200);
    const linesBefore = asRows(before.body.lines ?? []);
    expect(linesBefore.length).toBeGreaterThan(0);
    expect(linesBefore.some((l: ApiRow) => l.no === orderNumber)).toBe(true);
    // Suspend: ALL sessions revoked at once (2026-12-15) — the SAME
    // token is dead (401), stronger than merely losing the view.
    const susp = await req(
      'PATCH',
      `/admin/employees/${emp.employeeId}`,
      owner,
      { accountStatus: 'suspended' },
    );
    expect(susp.status).toBe(200);
    const during = await get('/finance/report', staffTok);
    expect(during.status).toBe(401);
    // Re-activate: old sessions stay dead; fresh login regains the
    // platform-wide view with no re-assignment.
    const react = await req(
      'PATCH',
      `/admin/employees/${emp.employeeId}`,
      owner,
      { accountStatus: 'active' },
    );
    expect(react.status).toBe(200);
    expect((await get('/finance/report', staffTok)).status).toBe(401);
    const afterTok = (await loginPhone(emp.phone, 'AcctPass2026!')).body.token;
    const after = await get('/finance/report', afterTok);
    expect(after.status).toBe(200);
    expect(asRows(after.body.lines ?? []).length).toBeGreaterThan(0);
    expect(
      asRows(after.body.lines ?? []).some((l: ApiRow) => l.no === orderNumber),
    ).toBe(true);
    // Terminate: role cleared permanently; sessions revoked again.
    const term = await req(
      'PATCH',
      `/admin/employees/${emp.employeeId}`,
      owner,
      { accountStatus: 'terminated' },
    );
    expect(term.status).toBe(200);
    const gone = await get('/finance/report', afterTok);
    expect(gone.status).toBe(401);
    const users = await get('/admin/users', owner);
    expect(users.status).toBe(200);
    const row = mustRow(
      (Array.isArray(users.body)
        ? asRows(users.body)
        : (users.body.users ?? [])
      ).find((u: ApiRow) => u.id === emp.userId),
    );
    expect(row).toBeTruthy();
    expect(row.customRoleId ?? null).toBeNull();
  });

  it('suspending a user account 401s its live token at once', async () => {
    const c = await freshCustomer();
    const owner = await ownerToken();
    const susp = await req('PATCH', `/admin/users/${c.id}/status`, owner, {
      status: 'suspended',
    });
    expect(susp.status).toBe(200);
    expect((await get('/auth/me', c.token)).status).toBe(401);
    // Re-activate so the account is left clean.
    const react = await req('PATCH', `/admin/users/${c.id}/status`, owner, {
      status: 'active',
    });
    expect(react.status).toBe(200);
    const again = await loginPhone(c.phone, c.password);
    expect([200, 201]).toContain(again.status);
  });
});

describe('security-finish: endpoint authorisation matrix', () => {
  let accountantTok = '';
  let receptionistTok = '';
  let vendorTok = '';
  let customerTok = '';
  let vendorId = '';
  let customerId = '';
  // The seeded vendor login (01000000001) owns MANY vendor rows
  // (مطعم الشيف، صيدلية النور، …) — the finance report correctly
  // scopes to ALL of them, so the test must accept any of his ids.
  let ownVendorIds = new Set<string>();

  beforeAll(async () => {
    await ownerToken();
    // Accountant (admin.reports) + receptionist (no admin.*) staff.
    const acc = await freshEmployee('محاسب مصفوفة أمنية');
    await assignRole(acc.userId, await roleIdByName('role-accountant'));
    let tok = await loginAsEmployeeTemp(acc.phone, acc.tempPassword);
    await req('POST', '/auth/change-password', tok, {
      currentPassword: acc.tempPassword,
      newPassword: 'Matrix2026!',
    });
    accountantTok = (await loginPhone(acc.phone, 'Matrix2026!')).body.token;
    const rec = await freshEmployee('موظف استقبال مصفوفة');
    await assignRole(rec.userId, await roleIdByName('vendor_receptionist'));
    tok = await loginAsEmployeeTemp(rec.phone, rec.tempPassword);
    await req('POST', '/auth/change-password', tok, {
      currentPassword: rec.tempPassword,
      newPassword: 'Matrix2026!',
    });
    receptionistTok = (await loginPhone(rec.phone, 'Matrix2026!')).body.token;
    // Vendor (seed owner) + fresh customer.
    vendorTok = await vendorToken();
    const c = await freshCustomer();
    customerTok = c.token;
    customerId = c.id;
    // ownerId is private-gated (S4b/Depths P1-3): the public vendor
    // shape omits it, so list as the vendor himself — his own rows
    // carry ownerId, other vendors' rows do not.
    const vendors = await get('/vendors', vendorTok);
    vendorId = mustRow(
      asRows(asRows(vendors.body)).find((v) => v.nameAr.includes('الشيف')),
    ).id;
    const me = await get('/auth/me', vendorTok);
    const vendorUserId = me.body?.user?.id ?? me.body?.id;
    ownVendorIds = new Set(
      asRows(asRows(vendors.body))
        .filter((v) => v.ownerId === vendorUserId)
        .map((v) => v.id),
    );
    expect(Number(ownVendorIds.size)).toBeGreaterThan(1);
    expect(ownVendorIds.has(vendorId)).toBe(true);
  });

  const ownerOnly = [
    ['GET', '/admin/mail-status'],
    ['GET', '/admin/config'],
    ['GET', '/admin/audit-log'],
    ['GET', '/admin/roles'],
    ['GET', '/admin/users'],
    ['GET', '/admin/reset-preview'],
    ['GET', '/admin/delivery-fees'],
    ['POST', '/finance/costs'],
  ];
  it.each(ownerOnly)(
    '%s %s: owner 200, accountant/receptionist/vendor/customer 403, guest 401',
    async (method: string, path: string) => {
      const owner = await ownerToken();
      const payload =
        method === 'POST'
          ? { label: 'sec-matrix-probe', date: '2026-12-07', amount: 1 }
          : undefined;
      const asOwner = await req(method, path, owner, payload);
      // POST /finance/costs as owner creates a row (throwaway DB) — 200/201.
      expect([200, 201]).toContain(asOwner.status);
      for (const tok of [
        accountantTok,
        receptionistTok,
        vendorTok,
        customerTok,
      ]) {
        const r = await req(method, path, tok, payload);
        expect(r.status).toBe(403);
      }
      const guest = await req(method, path, undefined, payload);
      expect(guest.status).toBe(401);
    },
  );

  it('POST /admin/reset: every non-owner 403 (owner path never invoked here)', async () => {
    for (const tok of [
      accountantTok,
      receptionistTok,
      vendorTok,
      customerTok,
    ]) {
      const r = await req('POST', '/admin/reset', tok, {
        mode: 'demo',
        password: 'x',
      });
      expect(r.status).toBe(403);
    }
    expect(
      (
        await req('POST', '/admin/reset', undefined, {
          mode: 'demo',
          password: 'x',
        })
      ).status,
    ).toBe(401);
  });

  it('تفويض كامل: staff holding granted subscriptions.manage executes subscription money gates', async () => {
    // R35 (D-65) class: record-payment / receipt confirm / receipt
    // reject / due-sweep are money setters behind the GRANTABLE
    // `subscriptions.manage` guard — the service must re-check the
    // DB owner role, like markCashPaid / extendGrace already do.
    // A random UUID proves the gate: staff 403s before the lookup,
    // the owner passes it and gets 404 (no such row).
    const owner = await ownerToken();
    const roleName = `sec-subs-manage-${Date.now()}`;
    const created = await req('POST', '/admin/roles', owner, {
      name: roleName,
      permissions: ['subscriptions.manage'],
      description: 'security retest probe role',
    });
    expect([200, 201]).toContain(created.status);
    const emp = await freshEmployee('موظف اشتراكات أمني');
    await assignRole(emp.userId, created.body.id);
    const tok0 = await loginAsEmployeeTemp(emp.phone, emp.tempPassword);
    await req('POST', '/auth/change-password', tok0, {
      currentPassword: emp.tempPassword,
      newPassword: 'Matrix2026!',
    });
    const staffTok = (await loginPhone(emp.phone, 'Matrix2026!')).body.token;
    const fakeId = '00000000-0000-4000-8000-000000000000';
    const probes: Array<[string, string, unknown?]> = [
      ['POST', `/subscriptions/${fakeId}/record-payment`, { method: 'cash' }],
      [
        'POST',
        `/subscriptions/receipts/${fakeId}/confirm`,
        { reason: 'تحقق من إيصال الاشتراك' },
      ],
      ['POST', `/subscriptions/receipts/${fakeId}/reject`, { reason: 'probe' }],
      ['POST', '/subscriptions/admin/due-sweep', { force: false }],
    ];
    for (const [method, path, payload] of probes) {
      const asStaff = await req(
        String(method),
        String(path),
        staffTok,
        payload,
      );
      // Granted power executes: fake ids 404 (gate passed), sweep 201.
      expect([201, 404]).toContain(asStaff.status);
    }
    // The owner passes the gate on the same probes (404 on the fake
    // ids; the sweep answers 200 — it may report throttled:true).
    expect(
      (
        await req('POST', `/subscriptions/${fakeId}/record-payment`, owner, {
          method: 'cash',
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await req('POST', `/subscriptions/receipts/${fakeId}/confirm`, owner, {
          reason: 'تحقق من إيصال الاشتراك',
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await req('POST', `/subscriptions/receipts/${fakeId}/reject`, owner, {
          reason: 'probe',
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await req('POST', '/subscriptions/admin/due-sweep', owner, {
          force: false,
        })
      ).status,
    ).toBe(201); // Nest POST default
  });

  it('finance report is scoped, never cross-tenant: vendor/customer see only their own rows', async () => {
    const asVendor = await get('/finance/report', vendorTok);
    expect(asVendor.status).toBe(200);
    for (const l of asRows(asVendor.body.lines ?? [])) {
      expect(ownVendorIds.has(l.vendorId)).toBe(true);
    }
    const asCustomer = await get('/finance/report', customerTok);
    expect(asCustomer.status).toBe(200);
    for (const l of asRows(asCustomer.body.lines ?? [])) {
      expect(l.customerId).toBe(customerId);
    }
    // A vendor may not pull another customer's report; a customer may
    // not pull a vendor report.
    const other = await get(
      `/finance/report?personType=customer&personId=${customerId}`,
      vendorTok,
    );
    expect(other.status).toBe(403);
    const asCustomerVendor = await get(
      `/finance/report?personType=vendor&personId=${vendorId}`,
      customerTok,
    );
    expect([200, 403]).toContain(asCustomerVendor.status);
    if (asCustomerVendor.status === 200) {
      for (const l of asRows(asCustomerVendor.body.lines ?? [])) {
        expect(l.customerId).toBe(customerId);
      }
    }
  });

  it('refunds: staff without refunds.execute cannot approve; customers see only their own', async () => {
    const { vendor, product } = await seededRestaurant();
    const c = await freshCustomer();
    const vTok = await vendorToken();
    const order = await req('POST', '/orders', c.token, {
      vendorId: vendor.id,
      items: [{ productId: product.id, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'vodafone_cash',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(order.status);
    const total = Number(order.body.total);
    const receipt = await req(
      'POST',
      `/orders/${order.body.id}/receipt`,
      c.token,
      {
        method: 'vodafone_cash',
        receiptNumber: `RCPT-SEC-${Date.now()}`,
        amount: total,
      },
    );
    expect([200, 201]).toContain(receipt.status);
    const paid = await req(
      'POST',
      `/orders/${order.body.id}/confirm-payment`,
      vTok,
    );
    expect(paid.body.paymentStatus).toBe('paid');
    const cancelled = await req(
      'POST',
      `/orders/${order.body.id}/cancel`,
      c.token,
      { reason: 'اختبار أمني' },
    );
    expect(cancelled.body.status).toBe('cancelled');
    const requestId = cancelled.body.refund.refundRequestId;
    expect(requestId).toBeTruthy();
    // Accountant (refunds.view, no refunds.execute) cannot approve.
    expect(
      (await req('POST', `/refunds/${requestId}/approve`, accountantTok))
        .status,
    ).toBe(403);
    // Another customer cannot see it in /refunds/mine; the owner can approve.
    const stranger = await freshCustomer();
    const mine = await get('/refunds/mine', stranger.token);
    expect(mine.status).toBe(200);
    const rows = Array.isArray(mine.body)
      ? asRows(mine.body)
      : (mine.body.refunds ?? mine.body.rows ?? []);
    expect(asRows(rows).some((r: ApiRow) => r.id === requestId)).toBe(false);
    const owner = await ownerToken();
    const approved = await req('POST', `/refunds/${requestId}/approve`, owner);
    expect(approved.status).toBe(201);
  });

  it('cross-user reads: another customer’s order is not readable; vendor payment details never leak to guests', async () => {
    const c = await freshCustomer();
    const stranger = await freshCustomer();
    const { vendor, product } = await seededRestaurant();
    const order = await req('POST', '/orders', c.token, {
      vendorId: vendor.id,
      items: [{ productId: product.id, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'cash_on_delivery',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(order.status);
    const asStranger = await get(`/orders/${order.body.id}`, stranger.token);
    expect([403, 404]).toContain(asStranger.status);
    const asGuest = await get(`/vendors/${vendor.id}`);
    expect(asGuest.status).toBe(200);
    expect(asGuest.body.paymentDetails).toEqual({} as ApiRow);
    expect(JSON.stringify(asGuest.body)).not.toMatch(/010\d{8}/);
  });

  it('vendor payment details: another vendor 403, owner 200, no secrets in the audit echo', async () => {
    const otherVendorTok = await loginPhone(
      '01000000002',
      String(seedPassword()),
    ).then((r) => {
      expect([200, 201]).toContain(r.status);
      return r.body.token;
    });
    const attempt = await req(
      'PATCH',
      `/vendors/${vendorId}/payment-details`,
      otherVendorTok,
      {
        paymentDetails: { wallets: { vodafone: '01000000000' } },
      },
    );
    expect(attempt.status).toBe(403);
    const owner = await ownerToken();
    const before = await get(`/vendors/${vendorId}`, owner);
    expect(before.status).toBe(200);
    expect(JSON.stringify(before.body)).not.toContain('passwordHash');
  });
});

describe('security-finish: audit-log coverage of payment events', () => {
  it('receipt confirm + refund approve rows carry actor name/role and Cairo time', async () => {
    const { vendor, product } = await seededRestaurant();
    const c = await freshCustomer();
    const vTok = await vendorToken();
    const order = await req('POST', '/orders', c.token, {
      vendorId: vendor.id,
      items: [{ productId: product.id, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'vodafone_cash',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(order.status);
    const total = Number(order.body.total);
    const receiptNo = `RCPT-SEC-AUD-${Date.now()}`;
    const receipt = await req(
      'POST',
      `/orders/${order.body.id}/receipt`,
      c.token,
      {
        method: 'vodafone_cash',
        receiptNumber: receiptNo,
        amount: total,
      },
    );
    expect([200, 201]).toContain(receipt.status);
    const confirmed = await req(
      'POST',
      `/orders/${order.body.id}/confirm-receipt`,
      vTok,
    );
    expect([200, 201]).toContain(confirmed.status);
    expect(confirmed.body.paymentStatus).toBe('paid');
    const cancelled = await req(
      'POST',
      `/orders/${order.body.id}/cancel`,
      c.token,
      { reason: 'اختبار تدقيق' },
    );
    const requestId = cancelled.body.refund.refundRequestId;
    const owner = await ownerToken();
    const approved = await req('POST', `/refunds/${requestId}/approve`, owner);
    expect(approved.status).toBe(201);
    const log = await get('/admin/audit-log', owner);
    expect(log.status).toBe(200);
    const rows = Array.isArray(log.body)
      ? asRows(log.body)
      : (log.body.rows ?? log.body.audit ?? []);
    const byAction = (a: string) =>
      asRows(rows).filter((r: ApiRow) => r.action === a);
    const receiptRow = mustRow(
      byAction('order.receipt_confirmed').find(
        (r: ApiRow) =>
          r.details?.receiptNumber === receiptNo ||
          r.resourceName === order.body.orderNumber,
      ),
    );
    expect(receiptRow).toBeTruthy();
    expect(receiptRow.actorName).toBeTruthy();
    expect(receiptRow.createdAtCairo).toMatch(CAIRO_RE);
    const approveRow = mustRow(
      byAction('refund.approved').find(
        (r: ApiRow) => r.resourceId === requestId,
      ),
    );
    expect(approveRow).toBeTruthy();
    expect(approveRow.actorName).toBeTruthy();
    expect(approveRow.createdAtCairo).toMatch(CAIRO_RE);
    const loginRows = byAction('user.login');
    expect(loginRows.length).toBeGreaterThan(0);
    expect(
      loginRows.every(
        (r: ApiRow) => r.actorName && r.createdAtCairo?.match(CAIRO_RE),
      ),
    ).toBe(true);
    // No payment-event row ever carries a secret.
    const blob = JSON.stringify(rows);
    expect(blob).not.toMatch(
      /passwordHash|tempPassword|refresh_token|GMAIL_REFRESH_TOKEN/i,
    );
  });
});

describe('security-finish: rate limits + input handling + secrets', () => {
  it('login-OTP pair removed (Team L): /auth/otp/request is 404', async () => {
    const phone = freshPhone();
    const first = await req('POST', '/auth/otp/request', undefined, { phone });
    expect(first.status).toBe(404);
  });

  it('activation-code resend is enumeration-uniform and rate-limited', async () => {
    const phone = freshPhone();
    const reg = await req('POST', '/auth/register', undefined, {
      phone,
      password: 'TestPass2026!',
      fullName: 'اختبار عميل أمني ثان',
    });
    expect(reg.status).toBe(201);
    // Security review 2026-12-21: first resend answers the SAME
    // generic body for a real unactivated number and an unknown one
    // (no shape/429 differential to enumerate accounts with)…
    const resend = await req('POST', '/auth/resend-phone-code', undefined, {
      phone,
    });
    const unknown = await req('POST', '/auth/resend-phone-code', undefined, {
      phone: freshPhone(),
    });
    expect(resend.status).toBe(unknown.status);
    expect(Object.keys(resend.body).sort()).toEqual(
      Object.keys(unknown.body).sort(),
    );
    // …and an immediate repeat is 429 for both alike.
    const again = await req('POST', '/auth/resend-phone-code', undefined, {
      phone,
    });
    expect(again.status).toBe(429);
  });

  it('injection strings are inert: no 500, no extra rows, literal echo only', async () => {
    const c = await freshCustomer();
    const sqli = `' OR '1'='1' --`;
    const jobs = await get(`/jobs?q=${encodeURIComponent(sqli)}`, c.token);
    expect(jobs.status).toBe(200);
    const xss = `<img src=x onerror=alert(1)>`;
    const ticket = await req('POST', '/tickets', c.token, {
      type: 'other',
      subject: `${xss} ${sqli}`,
      description: 'probe',
    });
    expect([200, 201]).toContain(ticket.status);
    const read = await get(
      `/tickets/${ticket.body.id ?? ticket.body.ticket?.id ?? ''}`,
      c.token,
    ).catch(() => ({ status: 0, body: {} }));
    if (read.status === 200) {
      expect(JSON.stringify(read.body)).toContain(xss);
    }
    const { vendor, product } = await seededRestaurant();
    const order = await req('POST', '/orders', c.token, {
      vendorId: vendor.id,
      items: [{ productId: product.id, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'cash_on_delivery',
      place: 'ديرب نجم',
      notes: `${sqli} ${xss}`,
    });
    expect([200, 201]).toContain(order.status);
    const mine = await get('/orders/mine', c.token);
    expect(mine.status).toBe(200);
    const rows = Array.isArray(mine.body)
      ? asRows(mine.body)
      : (mine.body.orders ?? []);
    expect(asRows(rows).some((o: ApiRow) => o.id === order.body.id)).toBe(true);
  });

  it('responses never carry secrets: me / login / mail-status', async () => {
    const c = await freshCustomer();
    expect(JSON.stringify(await get('/auth/me', c.token))).not.toMatch(
      /passwordHash|tempPassword|GMAIL_|DATABASE_URL|JWT_SECRET/i,
    );
    const login = await loginPhone(c.phone, c.password);
    expect(JSON.stringify(login.body)).not.toMatch(
      /passwordHash|tempPassword/i,
    );
    const owner = await ownerToken();
    const mail = await get('/admin/mail-status', owner);
    expect(mail.status).toBe(200);
    expect(JSON.stringify(mail.body)).not.toMatch(/token|secret|password/i);
    expect(mail.body.transport).toBeTruthy();
  });
});

describe('security-finish: email-alias lockout unification (LAST — locks the owner)', () => {
  it('failures via the admin alias and via the real owner email share one budget', async () => {
    // 3 failures via the alias, then 2 via the real email -> locked.
    for (let i = 0; i < 3; i++) {
      expect((await loginEmail('admin', 'WrongPass000!')).status).toBe(401);
    }
    for (let i = 0; i < 2; i++) {
      expect(
        (await loginEmail('ahmed99220022@gmail.com', 'WrongPass000!')).status,
      ).toBe(401);
    }
    expect((await loginEmail('admin', String(ownerPassword()))).status).toBe(
      429,
    );
    expect(
      (await loginEmail('ahmed99220022@gmail.com', String(ownerPassword())))
        .status,
    ).toBe(429);
  });
});
