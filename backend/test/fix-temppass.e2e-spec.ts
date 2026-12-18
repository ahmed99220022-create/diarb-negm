// fix-temppass e2e (HTTP, real API over $API_BASE — same pattern as
// test/unified-login.e2e-spec.ts). The API must be running on a FRESH
// seeded DB (SEED=true); OWNER_PASSWORD + SEED_DEFAULT_PASSWORD required.
//
// D10 (live re-check Part B, 2026-12-08): every FIRST-use owner-issued
// temporary password was rejected with 401 — منى (two different temps),
// test vendor 01000000996, test customer 01000000997, courier
// 01000000004. Third occurrence (fill-test courier, audit leg 5).
// This spec pins the contract: a temp from POST
// /admin/users/:id/reset-password (and from POST
// /admin/employees/:id/temp-password) must log the user in on FIRST use,
// for every role, on both the phone and the email login paths, and the
// forced-change flow must then accept it as the current password.
//
// D1 (same re-check): in the owner «تصرّف كموظف» view منى's orders list
// is EMPTY while her dashboard shows 18 orders. Root cause in code:
// GET /orders (and /bookings) gate unscoped staff reads on
// unscopedStaffMayReadAll, which requires User.customRoleId — a
// matrix-role employee (active Employee record, no custom role) fails
// it and falls to the scoped branch (own rows only = 0). This spec pins
// the fixed gate: an impersonated matrix-role employee reads ALL rows,
// while a plain customer still reads only his own (no leak).
//
// Name list: GET /auth/employees was REMOVED by unified login (its 404
// is pinned in unified-login.e2e-spec.ts) but the frontend act-as list
// still calls it, so the list never loads. The act-as list must come
// from GET /admin/employees — this spec pins that endpoint's shape.
const BASE = process.env.API_BASE || 'http://localhost:3000';

jest.setTimeout(60000);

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
  return `010${String(Date.now()).slice(-8, -1)}${seq++ % 10}`;
}
function freshEmail(tag: string): string {
  return `temppass-${tag}-${Date.now()}-${seq++}@example.com`;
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

async function userIdByPhone(admin: string, phone: string): Promise<string> {
  const users = await req('GET', '/admin/users', admin);
  expect(users.status).toBe(200);
  const row = ((users.body as unknown as Record<string, unknown>[]) ?? []).find(
    (u) => u.phone === phone,
  ) as Record<string, unknown> | undefined;
  expect(row?.id).toBeTruthy();
  return row!.id as string;
}

/** Owner reset via the member-directory path. Returns the one-time temp. */
async function resetViaAdmin(admin: string, userId: string): Promise<string> {
  const { status, body } = await req(
    'POST',
    `/admin/users/${userId}/reset-password`,
    admin,
    {},
  );
  expect([200, 201]).toContain(status);
  expect((body.tempPassword as string) || '').toMatch(/^Diarb-Temp-/);
  return body.tempPassword as string;
}

async function loginPhone(phone: string, password: string) {
  return req('POST', '/auth/login', undefined, { phone, password });
}

async function loginEmail(email: string, password: string) {
  return req('POST', '/auth/login-email', undefined, { email, password });
}

/** Register a fresh customer (unverified) and return phone + token. */
async function freshCustomer(): Promise<{
  phone: string;
  token: string;
  id: string;
}> {
  const phone = freshPhone();
  const reg = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'InitPass123',
    fullName: 'عميل اختبار كلمة مؤقتة',
  });
  expect(reg.status).toBe(201);
  // Owner reset also activates (R41/R48) — the login below uses the
  // reset temp, so no activation code is needed.
  const admin = await ownerToken();
  const id = await userIdByPhone(admin, phone);
  return { phone, token: '', id };
}

async function freshCustomerToken(): Promise<{ phone: string; token: string }> {
  const phone = freshPhone();
  const reg = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'InitPass123',
    fullName: 'عميل اختبار كلمة مؤقتة',
  });
  expect(reg.status).toBe(201);
  // Activate via the owner reset below is covered elsewhere; here the
  // account needs a usable session, so verify by code is impossible
  // without mail — use the owner activate control instead.
  const admin = await ownerToken();
  const id = await userIdByPhone(admin, phone);
  const act = await req('POST', `/admin/users/${id}/activate`, admin, {});
  expect([200, 201]).toContain(act.status);
  const login = await loginPhone(phone, 'InitPass123');
  expect([200, 201]).toContain(login.status);
  return { phone, token: login.body.token as string };
}

describe('fix-temppass — D10 first-use temporary passwords', () => {
  let admin = '';

  beforeAll(async () => {
    admin = await ownerToken();
  });

  it('D10-1 fresh customer: owner reset temp logs in on FIRST use (phone)', async () => {
    const { phone, id } = await freshCustomer();
    const temp = await resetViaAdmin(admin, id);
    const login = await loginPhone(phone, temp);
    expect([200, 201]).toContain(login.status);
    expect(login.body.token).toBeTruthy();
    expect(login.body.mustChangePassword).toBe(true);
    const ch = await req(
      'POST',
      '/auth/change-password',
      login.body.token as string,
      {
        currentPassword: temp,
        newPassword: 'CustTemp123',
      },
    );
    expect([200, 201]).toContain(ch.status);
    const relogin = await loginPhone(phone, 'CustTemp123');
    expect([200, 201]).toContain(relogin.status);
    expect(relogin.body.mustChangePassword).toBe(false);
  });

  it('D10-2 fresh vendor: owner reset temp logs in on FIRST use (phone)', async () => {
    const { phone, token } = await freshCustomerToken();
    const cats = await req('GET', '/categories');
    expect(cats.status).toBe(200);
    const food =
      (cats.body as unknown as Record<string, unknown>[]).find(
        (c) => c.slug === 'food',
      ) ?? (cats.body as unknown as Record<string, unknown>[])[0];
    expect(food?.id).toBeTruthy();
    const v = await req('POST', '/vendors', token, {
      nameAr: `نشاط اختبار مؤقت ${Date.now()}`,
      categoryId: food!.id as string,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(v.status);
    const appr = await req(
      'PATCH',
      `/vendors/${(v.body as Record<string, unknown>).id}/status`,
      admin,
      { status: 'approved' },
    );
    expect(appr.status).toBe(200);
    const id = await userIdByPhone(admin, phone);
    const temp = await resetViaAdmin(admin, id);
    const login = await loginPhone(phone, temp);
    expect([200, 201]).toContain(login.status);
    expect(login.body.token).toBeTruthy();
    expect(login.body.mustChangePassword).toBe(true);
    expect(login.body.role).toBe('vendor');
  });

  it('D10-3 fresh courier: owner reset temp logs in on FIRST use (phone)', async () => {
    const { phone, token } = await freshCustomerToken();
    const reg = await req('POST', '/couriers/register', token, {
      company: 'حر',
      gpsAcknowledged: true,
      vehicleType: 'motorcycle',
    });
    expect([200, 201]).toContain(reg.status);
    const id = await userIdByPhone(admin, phone);
    const temp = await resetViaAdmin(admin, id);
    const login = await loginPhone(phone, temp);
    expect([200, 201]).toContain(login.status);
    expect(login.body.token).toBeTruthy();
    expect(login.body.mustChangePassword).toBe(true);
  });

  it('D10-4 employee (create path): temp from with-user logs in on FIRST use', async () => {
    const phone = freshPhone();
    const { status, body } = await req(
      'POST',
      '/admin/employees/with-user',
      admin,
      {
        fullName: 'موظف اختبار مؤقت عام',
        phone,
        jobTitle: 'كاشير',
      },
    );
    expect([200, 201]).toContain(status);
    expect((body.tempPassword as string) || '').toMatch(/^Diarb-Temp-/);
    const temp = body.tempPassword as string;
    const login = await loginPhone(phone, temp);
    expect([200, 201]).toContain(login.status);
    expect(login.body.token).toBeTruthy();
    expect(login.body.mustChangePassword).toBe(true);
    expect(
      (login.body.employee as Record<string, unknown> | null)?.jobTitle,
    ).toBe('كاشير');
  });

  it('D10-5 employee (ops temp path): POST /admin/employees/:id/temp-password temp logs in on FIRST use', async () => {
    const phone = freshPhone();
    const created = await req('POST', '/admin/employees/with-user', admin, {
      fullName: 'موظف اختبار مؤقت ب',
      phone,
      jobTitle: 'محاسب',
    });
    expect([200, 201]).toContain(created.status);
    const employeeId = (created.body.employee as Record<string, unknown>)
      .id as string;
    const { status, body } = await req(
      'POST',
      `/admin/employees/${employeeId}/temp-password`,
      admin,
      {},
    );
    expect([200, 201]).toContain(status);
    expect((body.tempPassword as string) || '').toMatch(/^Diarb-Temp-/);
    const login = await loginPhone(phone, body.tempPassword as string);
    expect([200, 201]).toContain(login.status);
    expect(login.body.token).toBeTruthy();
    expect(login.body.mustChangePassword).toBe(true);
  });

  it('D10-6 employee with email: admin reset temp logs in on FIRST use (email path)', async () => {
    const phone = freshPhone();
    const email = freshEmail('emp');
    const created = await req('POST', '/admin/employees/with-user', admin, {
      fullName: 'موظف اختبار مؤقت ج',
      phone,
      jobTitle: 'محاسب',
      email,
    });
    expect([200, 201]).toContain(created.status);
    const userId = await userIdByPhone(admin, phone);
    const temp = await resetViaAdmin(admin, userId);
    const login = await loginEmail(email, temp);
    expect([200, 201]).toContain(login.status);
    expect(login.body.token).toBeTruthy();
    expect(login.body.mustChangePassword).toBe(true);
    expect(
      (login.body.employee as Record<string, unknown> | null)?.jobTitle,
    ).toBe('محاسب');
  });

  it('D10-7 seed courier 01000000004 (live failing account): reset temp logs in on FIRST use', async () => {
    const id = await userIdByPhone(admin, '01000000004');
    const temp = await resetViaAdmin(admin, id);
    const login = await loginPhone('01000000004', temp);
    expect([200, 201]).toContain(login.status);
    expect(login.body.token).toBeTruthy();
    expect(login.body.mustChangePassword).toBe(true);
    // Restore the SEED password (not a new one) so later specs on this
    // fresh DB — e.g. unified-login's seed-courier login — are unaffected.
    const ch = await req(
      'POST',
      '/auth/change-password',
      login.body.token as string,
      {
        currentPassword: temp,
        newPassword: seedPassword(),
      },
    );
    expect([200, 201]).toContain(ch.status);
  });

  it('D10-8 seed منى 01000000200 (live failing account): reset temp logs in on FIRST use', async () => {
    const id = await userIdByPhone(admin, '01000000200');
    const temp = await resetViaAdmin(admin, id);
    const login = await loginPhone('01000000200', temp);
    expect([200, 201]).toContain(login.status);
    expect(login.body.token).toBeTruthy();
    expect(login.body.mustChangePassword).toBe(true);
    const emp = login.body.employee as Record<string, unknown> | null;
    expect(emp).toBeTruthy();
    expect(emp!.accountStatus).toBe('active');
    // Restore the SEED password (not a new one) so later specs on this
    // fresh DB — e.g. unified-login's seed-منى login — are unaffected.
    const ch = await req(
      'POST',
      '/auth/change-password',
      login.body.token as string,
      {
        currentPassword: temp,
        newPassword: seedPassword(),
      },
    );
    expect([200, 201]).toContain(ch.status);
  });

  it('D10-9 double reset: only the LATEST temp works, the earlier one 401s', async () => {
    const { phone, id } = await freshCustomer();
    const temp1 = await resetViaAdmin(admin, id);
    const temp2 = await resetViaAdmin(admin, id);
    expect(temp2).not.toBe(temp1);
    const stale = await loginPhone(phone, temp1);
    expect(stale.status).toBe(401);
    const live = await loginPhone(phone, temp2);
    expect([200, 201]).toContain(live.status);
    expect(live.body.token).toBeTruthy();
  });

  it('D10-10 assertOwner: staff holding admin.users must NOT reset another user (403)', async () => {
    // NOTE: 'admin.users' is deliberately NOT grantable to a custom role
    // (role-permissions.ts: assertGrantablePermissions rejects it), so no
    // staff account can ever hold it — the route guard is the live
    // defence, and assertOwner in resetUserPassword is the second line.
    // This test pins the HTTP property with a real grantable staff role:
    // a staff user with a genuine permission still gets 403 on reset.
    const role = await req('POST', '/admin/roles', admin, {
      name: `role-temppass-probe-${Date.now()}`,
      permissions: ['orders.view'],
      description: 'probe role for D10 assertOwner',
    });
    expect([200, 201]).toContain(role.status);
    const roleId = (role.body as Record<string, unknown>).id as string;
    expect(roleId).toBeTruthy();
    const { phone, token } = await freshCustomerToken();
    const staffId = await userIdByPhone(admin, phone);
    const asg = await req(
      'POST',
      `/admin/users/${staffId}/assign-role`,
      admin,
      { customRoleId: roleId },
    );
    expect([200, 201]).toContain(asg.status);
    // The staff user still signs in with his own password (role REPLACES
    // the customer base, but login needs no permission).
    const staffLogin = await loginPhone(phone, 'InitPass123');
    expect([200, 201]).toContain(staffLogin.status);
    const staffTok = staffLogin.body.token as string;
    const victimId = await userIdByPhone(admin, '01000000003');
    const attempt = await req(
      'POST',
      `/admin/users/${victimId}/reset-password`,
      staffTok,
      {},
    );
    expect(attempt.status).toBe(403);
    // The victim's password is untouched: the seed password still works.
    const victim = await loginPhone('01000000003', seedPassword());
    expect([200, 201]).toContain(victim.status);
    void token;
  });
});

describe('fix-temppass — D1 matrix-role employee orders/bookings + name list', () => {
  let admin = '';

  beforeAll(async () => {
    admin = await ownerToken();
  });

  it('D1-1 impersonated matrix-role employee reads ALL orders and bookings', async () => {
    // Platform rows made by the seed customer.
    const customer = await loginPhone('01000000003', seedPassword());
    expect([200, 201]).toContain(customer.status);
    const custTok = customer.body.token as string;
    const vendors = await req('GET', '/vendors');
    expect(vendors.status).toBe(200);
    // The seed restaurant «الشيف» (product «فراخ») is the orderable
    // seed vendor — the «النور» pharmacy is suspended on Cairo-day 8+
    // for owing the current month (R43/R45), so an order there 400s.
    const vendor = (vendors.body as unknown as Record<string, unknown>[]).find(
      (v) => (v.nameAr as string).includes('الشيف'),
    );
    expect(vendor?.id).toBeTruthy();
    const prods = await req('GET', `/vendors/${vendor!.id as string}/products`);
    expect(prods.status).toBe(200);
    const product =
      (prods.body as unknown as Record<string, unknown>[]).find((p) =>
        (p.nameAr as string).includes('فراخ'),
      ) ?? (prods.body as unknown as Record<string, unknown>[])[0];
    expect(product?.id).toBeTruthy();
    const order = await req('POST', '/orders', custTok, {
      vendorId: vendor!.id,
      items: [{ productId: product!.id, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'cash_on_delivery',
      place: 'ديرب نجم',
    });
    if (![200, 201].includes(order.status)) {
      // Diagnostic: surface the server's 400 reason in the log.
      console.log('D1-1 order failed:', JSON.stringify(order.body));
    }
    expect([200, 201]).toContain(order.status);
    const orderId = (order.body as Record<string, unknown>).id as string;
    const resources = await req('GET', '/resources?type=field');
    expect(resources.status).toBe(200);
    const field = (resources.body as unknown as Record<string, unknown>[])[0];
    expect(field?.id).toBeTruthy();
    // Slot varies per run-minute (date offset + hour) so the spec is
    // re-runnable on the same throwaway DB: a fixed slot 409s on the
    // second run because the first run already booked it.
    const slot = Math.floor(Date.now() / 60000);
    const date = new Date(Date.now() + (120 + (slot % 7)) * 86400000)
      .toISOString()
      .slice(0, 10);
    const startTime = `${String(8 + (Math.floor(slot / 7) % 14)).padStart(2, '0')}:00`;
    const booking = await req('POST', '/bookings', custTok, {
      resourceId: field!.id,
      date,
      startTime,
      hoursCount: 1,
      paymentMethod: 'vodafone_cash',
    });
    expect([200, 201]).toContain(booking.status);
    const bookingId = (booking.body as Record<string, unknown>).id as string;

    // Seed منى: active Employee record. (The seed now assigns her the
    // staff custom role — F32-employee — so the gate under test is the
    // active Employee record, not the absence of a customRoleId; the
    // D10 fix made unscopedStaffMayReadAll accept hasActiveEmployeeRecord.)
    const monaId = await userIdByPhone(admin, '01000000200');
    const emps = await req('GET', '/admin/employees', admin);
    expect(emps.status).toBe(200);
    const monaEmp = (
      (emps.body as unknown as Record<string, unknown>[]) ?? []
    ).find((e) => (e.userId as string) === monaId) as
      Record<string, unknown> | undefined;
    expect(monaEmp?.id).toBeTruthy();
    const imp = await req('POST', '/auth/impersonate', admin, {
      employeeId: monaEmp!.id as string,
    });
    expect([200, 201]).toContain(imp.status);
    const impTok = imp.body.token as string;
    expect(impTok).toBeTruthy();

    const orders = await req('GET', '/orders', impTok);
    expect(orders.status).toBe(200);
    const orderRows = orders.body as unknown as Record<string, unknown>[];
    expect(orderRows.some((o) => o.id === orderId)).toBe(true);
    const bookings = await req('GET', '/bookings', impTok);
    expect(bookings.status).toBe(200);
    const bookingRows = bookings.body as unknown as Record<string, unknown>[];
    expect(bookingRows.some((b) => b.id === bookingId)).toBe(true);

    // No leak the other way: the plain customer still reads only his own rows.
    const mine = await req('GET', '/orders', custTok);
    expect(mine.status).toBe(200);
    const mineRows = mine.body as unknown as Record<string, unknown>[];
    expect(mineRows.length).toBeGreaterThan(0);
    expect(
      mineRows.every(
        (o) => o.userId === (customer.body as Record<string, unknown>).id,
      ),
    ).toBe(true);
  });

  it('D1-2 name list: GET /admin/employees returns the act-as list shape (fullName + jobTitle)', async () => {
    const emps = await req('GET', '/admin/employees', admin);
    expect(emps.status).toBe(200);
    const list = emps.body as unknown as Record<string, unknown>[];
    expect(Array.isArray(list)).toBe(true);
    expect(list.length).toBeGreaterThan(0);
    const mona = list.find((e) =>
      (
        (e.user as Record<string, unknown> | undefined)?.fullName as string
      )?.includes('منى'),
    );
    expect(mona).toBeTruthy();
    expect(mona!.jobTitle).toBeTruthy();
    expect(mona!.accountStatus).toBe('active');
    // The removed endpoint stays removed (pinned by unified-login too).
    const gone = await req('GET', '/auth/employees', admin);
    expect(gone.status).toBe(404);
  });
});
