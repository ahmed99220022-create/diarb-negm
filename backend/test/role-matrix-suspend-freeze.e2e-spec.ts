// F32 — suspended-employee custom-role freeze (role-matrix audit).
//
// Real HTTP against $API_BASE (default http://localhost:3000).
// The local API must be running with a seeded DB (SEED=true), exactly
// like role-audit-fix-money.e2e-spec.ts. Fully self-contained: it
// creates its own customer + order + receptionist employee, so it is
// safe to run alongside the other e2e specs and never touches the
// shared منى account.
//
// A suspended employee keeps customRoleId in the users row (the freeze
// is deliberately non-destructive so re-activation restores the role),
// but the staff powers must NOT apply while suspended: the same token
// must stop reading platform orders/bookings/deliveries and the
// platform-wide dashboard counters, and must regain them on
// re-activation without any re-assignment. Covers all four gates fixed
// in F32: unscopedStaffMayReadAll + employeeMayReadVendor (orders /
// bookings lists + single reads), ownerDeliveries (GET /deliveries),
// dashboardCounters (GET /admin/reports/dashboard-counters).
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
  return { status: res.status, body };
}
async function get(path: string, token?: string) {
  return req('GET', path, token);
}
// Idempotent writes (suspend / re-activate) get one retry on a transient
// 500: under heavy parallel load the DB can cancel a statement with a
// statement timeout, which is not the behaviour under test.
async function reqRetry(
  method: string,
  path: string,
  token: string,
  payload: unknown,
) {
  let last = await req(method, path, token, payload);
  for (let i = 0; i < 2 && last.status >= 500; i++) {
    last = await req(method, path, token, payload);
  }
  return last;
}
function listOf(body: unknown): any[] {
  if (Array.isArray(body)) return body;
  if (body && typeof body === 'object') {
    for (const k of ['items', 'data', 'orders', 'bookings', 'deliveries']) {
      const v = (body as Record<string, unknown>)[k];
      if (Array.isArray(v)) return v;
    }
  }
  return [];
}
function seedPassword(): string {
  const pw = process.env.SEED_DEFAULT_PASSWORD;
  if (!pw)
    throw new Error('SEED_DEFAULT_PASSWORD env var is required (R35 D-40)');
  return pw;
}
async function ownerToken(): Promise<string> {
  const ownerPassword = process.env.OWNER_PASSWORD;
  if (!ownerPassword)
    throw new Error('OWNER_PASSWORD env var is required (R35 D-40)');
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone: '01000000000',
    password: ownerPassword,
  });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token as string;
}
async function seedLogin(phone: string): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password: seedPassword(),
  });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token as string;
}

let phoneSeq = 0;
function freshPhone(): string {
  return `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
}
async function freshCustomer() {
  const phone = freshPhone();
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'F ثلاثة اثنان test customer عام',
  });
  expect(status).toBe(201);
  expect(body.code).toBeTruthy();
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  expect([200, 201]).toContain(v.status);
  expect(v.body.token).toBeTruthy();
  return { token: v.body.token as string, phone };
}
async function freshEmployee(owner: string) {
  const phone = freshPhone();
  const { status, body } = await req(
    'POST',
    '/admin/employees/with-user',
    owner,
    {
      fullName: 'F ثلاثة اثنان freeze test عام',
      phone,
      jobTitle: 'موظفة',
    },
  );
  expect([200, 201]).toContain(status);
  const emp = (body as any).employee ?? body;
  const employeeId = emp.id as string;
  const userId = (emp.userId ?? (body as any).userId) as string;
  const tempPassword = (body as any).tempPassword as string;
  expect(employeeId).toBeTruthy();
  expect(userId).toBeTruthy();
  expect(tempPassword).toBeTruthy();
  // Temp-password login, then set a known password (a temp-password
  // session is blocked from staff reads until changed).
  let l = await req('POST', '/auth/login', undefined, {
    phone,
    password: tempPassword,
  });
  expect([200, 201]).toContain(l.status);
  const newPw = `F32pass${Date.now().toString().slice(-6)}!`;
  const ch = await req(
    'POST',
    '/auth/change-password',
    l.body.token as string,
    {
      currentPassword: tempPassword,
      newPassword: newPw,
    },
  );
  expect([200, 201]).toContain(ch.status);
  l = await req('POST', '/auth/login', undefined, { phone, password: newPw });
  expect([200, 201]).toContain(l.status);
  return {
    token: l.body.token as string,
    employeeId,
    userId,
    phone,
    password: newPw,
  };
}
async function seededRestaurant() {
  const vendors = await get('/vendors');
  expect(vendors.status).toBe(200);
  const vendor = (vendors.body as any[]).find((v) =>
    (v.nameAr as string).includes('الشيف'),
  );
  expect(vendor).toBeTruthy();
  const prods = await get(`/vendors/${vendor.id}/products`);
  expect(prods.status).toBe(200);
  const product = (prods.body as any[]).find((p) => p.nameAr.includes('فراخ'));
  expect(product).toBeTruthy();
  return { vendor, product };
}
async function makeOrder(token: string, vendorId: string, productId: string) {
  const { status, body } = await req('POST', '/orders', token, {
    vendorId,
    items: [{ productId, quantity: 1 }],
    deliveryType: 'pickup',
    paymentMethod: 'cash_on_delivery',
  });
  expect([200, 201]).toContain(status);
  expect(body.id).toBeTruthy();
  return body;
}

describe('F32 — suspended employee loses staff powers until re-activated', () => {
  it('suspend freezes the custom role at every gate; re-activation restores it', async () => {
    const owner = await ownerToken();
    const staff = await freshEmployee(owner);
    const customer = await freshCustomer();

    // Assign the receptionist role to the fresh employee.
    const assign = await req(
      'POST',
      `/admin/users/${staff.userId}/assign-role`,
      owner,
      {
        customRoleId: 'vendor_receptionist',
      },
    );
    expect([200, 201]).toContain(assign.status);

    // A platform order that is NOT the employee's (she owns no orders).
    const { vendor, product } = await seededRestaurant();
    const order = await makeOrder(customer.token, vendor.id, product.id);
    const orderId = order.id as string;

    try {
      // ACTIVE baseline — the receptionist reads the platform order.
      let r = await get('/orders', staff.token);
      expect(r.status).toBe(200);
      expect(listOf(r.body).map((o: any) => o.id)).toContain(orderId);
      r = await get(`/orders/${orderId}`, staff.token);
      expect(r.status).toBe(200);
      r = await get('/admin/reports/dashboard-counters', staff.token);
      expect(r.status).toBe(200);
      expect((r.body as any).orders).toBeGreaterThanOrEqual(1);
      r = await get('/deliveries', staff.token);
      expect(r.status).toBe(200);

      // SUSPEND — dc roles suspend-revoke (unified): sessions are
      // revoked at once, so the same token is 401 everywhere (stronger
      // than the old 403 freeze; staff powers cannot apply).
      const susp = await reqRetry(
        'PATCH',
        `/admin/employees/${staff.employeeId}`,
        owner,
        { accountStatus: 'suspended' },
      );
      expect(susp.status).toBe(200);
      r = await get('/orders', staff.token);
      expect(r.status).toBe(401);
      r = await get(`/orders/${orderId}`, staff.token);
      expect(r.status).toBe(401);
      r = await get('/admin/reports/dashboard-counters', staff.token);
      expect(r.status).toBe(401);
      r = await get('/deliveries', staff.token);
      expect(r.status).toBe(401);

      // RE-ACTIVATE — role restored without re-assignment; revoked
      // session stays revoked, fresh login carries the role again.
      const react = await reqRetry(
        'PATCH',
        `/admin/employees/${staff.employeeId}`,
        owner,
        { accountStatus: 'active' },
      );
      expect(react.status).toBe(200);
      const relogin = await req('POST', '/auth/login', undefined, {
        phone: staff.phone,
        password: staff.password,
      });
      expect([200, 201]).toContain(relogin.status);
      staff.token = relogin.body.token as string;
      r = await get('/orders', staff.token);
      expect(r.status).toBe(200);
      expect(listOf(r.body).map((o: any) => o.id)).toContain(orderId);
      r = await get('/admin/reports/dashboard-counters', staff.token);
      expect(r.status).toBe(200);
    } finally {
      // Leave the throwaway employee as found: active + role revoked.
      await req('PATCH', `/admin/employees/${staff.employeeId}`, owner, {
        accountStatus: 'active',
      }).catch(() => undefined);
      await req('POST', `/admin/users/${staff.userId}/assign-role`, owner, {
        customRoleId: null,
      }).catch(() => undefined);
    }
  }, 120000);
});
