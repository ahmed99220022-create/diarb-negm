// Employee-deep e2e (finish-32, slice F32-employee). HTTP, real API over
// $API_BASE — same pattern as test/unified-login.e2e-spec.ts. The API
// must be running on a FRESH seeded DB (SEED=true); OWNER_PASSWORD +
// SEED_DEFAULT_PASSWORD are required.
//
// Covers the employee journey end to end on the seeded fixture employee
// منى عبد الله (01000000200, vendor_receptionist):
//   - the 13 seeded departments + the 4 staff roles (exact permission
//     sets, matrix tick counts are unit-covered in role-permissions.spec)
//   - منى signs in with the seed password and carries exactly the 7
//     receptionist codes (seed fix F32-E1: the role is assigned in the
//     seed, mirroring live)
//   - D1: her GET /orders + /bookings return the platform's real rows
//     (equal to the owner's lists), and the dashboard counters show
//     real numbers with users hidden (F16)
//   - negatives: no order write, no audit log, no ops center, no
//     tickets, no roles, no finance surface beyond her own lines
//   - internal tasks: owner assigns, she completes; she cannot create,
//     reassign, or touch others' tasks; company-task delete is
//     owner-only (the delete itself is another slice's fix)
//   - support handling: a role-support employee lists/replies/assigns
//     tickets; the customer's ticket form accepts the platform's own
//     DN- order numbers (D4, incl. lowercase) and 400s/404s cleanly
//   - approvals: the audit log + approvals list record employee
//     sign-ins and actions with name + Cairo time (F12)

interface ApiBody {
  bookingNumber: string;
  bookings: number;
  customRoleName: string;
  employee: ApiBodyEmployee;
  id: string;
  mustChangePassword: boolean;
  orderId: string;
  orders: number;
  permissions: unknown[];
  role: string;
  status: string;
  tempPassword: string;
  token: string;
  totals: ApiBodyTotals;
  users: unknown;
  [key: string]: unknown;
}
interface ApiBodyItem {
  action: string;
  actorName: string;
  actorRole: unknown;
  bookingNumber: unknown;
  createdAtCairo: unknown;
  details: ApiBodyItemDetails;
  id: string;
  name: string;
  nameAr: string;
  orderNumber: string;
  permissions: unknown;
  phone: string;
  status: string;
  time: unknown;
}
interface ApiBodyEmployee {
  accountStatus: string;
  jobTitle: string;
}
interface ApiBodyTotals {
  count: number;
}
interface ApiBodyItemDetails {
  customRoleName: string;
}
function asArray(value: ApiBody): ApiBodyItem[];
function asArray<Item>(value: Item[]): Item[];
function asArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('expected an array response');
  return value as unknown[];
}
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
  const body = (await res.json().catch(() => ({}))) as ApiBody;
  return { status: res.status, body: body };
}
const get = (p: string, t?: string) => req('GET', p, t);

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

const RECEPTIONIST_PERMS = [
  'bookings.view',
  'categories.view',
  'deliveries.view',
  'notifications.view',
  'orders.view',
  'products.view',
  'vendors.view',
];
const EXPECTED_DEPARTMENTS = [
  'خدمة المستخدمين',
  'المبيعات والأنشطة التجارية',
  'متابعة الطلبات',
  'العمليات والتشغيل',
  'إدارة فريق التوصيل',
  'الحسابات والمالية',
  'التسويق والإعلانات',
  'مراجعة وتوثيق الأنشطة',
  'الدعم الفني',
  'إدارة الشكاوى',
  'إدارة الاشتراكات',
  'إدارة البيانات',
  'الموارد البشرية',
];

describe('employee-deep — roles, departments, منى panel', () => {
  let admin = '';
  let mona = '';
  let monaUserId = '';
  let customer = '';
  let orderId = '';
  let orderNo = '';
  let bookingNo = '';

  beforeAll(async () => {
    const { status, body } = await req('POST', '/auth/login', undefined, {
      phone: '01000000000',
      password: ownerPassword(),
    });
    expect([200, 201]).toContain(status);
    admin = body.token;
  });

  it('13 departments are seeded', async () => {
    const { status, body } = await get('/admin/departments', admin);
    expect(status).toBe(200);
    const names = (body as unknown as { nameAr: string }[]).map(
      (d) => d.nameAr,
    );
    for (const n of EXPECTED_DEPARTMENTS) expect(names).toContain(n);
    expect(names.length).toBe(13);
  });

  it('the 4 staff roles carry exactly their documented permission sets', async () => {
    const { status, body } = await get('/admin/roles', admin);
    expect(status).toBe(200);
    const byName = new Map(
      (body as unknown as { name: string; permissions: string[] }[]).map(
        (r) => [r.name, [...r.permissions].sort()] as const,
      ),
    );
    expect(byName.get('vendor_receptionist')).toEqual(RECEPTIONIST_PERMS);
    const acc = byName.get('role-accountant')!;
    expect(acc).toContain('admin.reports');
    expect(acc).not.toContain('orders.confirm_payment');
    expect(acc).not.toContain('bookings.confirm_payment');
    expect(acc).not.toContain('refunds.execute');
    const sup = byName.get('role-support')!;
    for (const c of [
      'tickets.view',
      'tickets.manage',
      'tickets.assign',
      'tasks.manage',
      'ops.view',
    ]) {
      expect(sup).toContain(c);
    }
    expect(sup).not.toContain('orders.confirm_payment');
    const con = byName.get('role-content')!;
    expect(con).not.toContain('orders.confirm_payment');
    expect(con).not.toContain('refunds.execute');
  });

  it('fixture employee منى signs in and carries exactly the 7 receptionist codes', async () => {
    const { status, body } = await req('POST', '/auth/login', undefined, {
      phone: '01000000200',
      password: seedPassword(),
    });
    expect([200, 201]).toContain(status);
    expect(body.token).toBeTruthy();
    expect(body.role).toBe('customer');
    expect(body.mustChangePassword).toBe(false);
    const emp = body.employee;
    expect(emp).toBeTruthy();
    expect(emp.jobTitle).toBe('موظفة');
    expect(emp.accountStatus).toBe('active');
    mona = body.token;
    const perms = await get('/auth/permissions', mona);
    expect(perms.status).toBe(200);
    expect([...((perms.body.permissions as string[]) ?? [])].sort()).toEqual(
      RECEPTIONIST_PERMS,
    );
    const users = await get('/admin/users', admin);
    const row = (users.body as unknown as { phone: string; id: string }[]).find(
      (u) => u.phone === '01000000200',
    )!;
    expect(row?.id).toBeTruthy();
    monaUserId = row.id;
  });

  it('D1 setup: a customer places a COD order + a field booking', async () => {
    const c = await req('POST', '/auth/login', undefined, {
      phone: '01000000003',
      password: seedPassword(),
    });
    expect([200, 201]).toContain(c.status);
    customer = c.body.token;
    const vendors = await get('/vendors', customer);
    const restaurant = (
      vendors.body as unknown as { id: string; nameAr: string }[]
    ).find((v) => v.nameAr === 'مطعم الشيف — ديرب نجم')!;
    expect(restaurant).toBeTruthy();
    const prods = await get(`/vendors/${restaurant.id}/products`, customer);
    const meal = (
      prods.body as unknown as { id: string; nameAr: string }[]
    ).find((p) => p.nameAr === 'وجبة فراخ مشوية')!;
    expect(meal).toBeTruthy();
    const o = await req('POST', '/orders', customer, {
      vendorId: restaurant.id,
      items: [{ productId: meal.id, quantity: 1 }],
      paymentMethod: 'cash_on_delivery',
      place: 'داخل مدينة ديرب نجم',
      deliveryType: 'delivery',
    });
    expect(o.status).toBe(201);
    orderId = o.body.id;
    const ownerOrders = await get('/orders', admin);
    const row = (
      ownerOrders.body as unknown as { id: string; orderNumber: string }[]
    ).find((x) => x.id === orderId)!;
    orderNo = row.orderNumber;
    expect(orderNo.startsWith('DN-')).toBe(true);
    const resources = await get('/resources?type=field', customer);
    const field = (resources.body as unknown as { id: string }[])[0];
    expect(field).toBeTruthy();
    const date = new Date(Date.now() + 60 * 86400000)
      .toISOString()
      .slice(0, 10);
    const b = await req('POST', '/bookings', customer, {
      resourceId: field.id,
      date,
      startTime: '14:00',
      hoursCount: 1,
      paymentMethod: 'vodafone_cash',
    });
    expect([200, 201]).toContain(b.status);
    bookingNo = b.body.bookingNumber;
    expect(bookingNo.startsWith('BK-')).toBe(true);
  });

  it('D1: منى GET /orders + /bookings equal the owner lists and include the new rows', async () => {
    const ownerOrders = await get('/orders', admin);
    const monaOrders = await get('/orders', mona);
    expect(monaOrders.status).toBe(200);
    const oNos = (ownerOrders.body as unknown as { orderNumber: string }[])
      .map((o) => o.orderNumber)
      .sort();
    const mNos = (monaOrders.body as unknown as { orderNumber: string }[])
      .map((o) => o.orderNumber)
      .sort();
    expect(mNos.length).toBeGreaterThan(0);
    expect(mNos).toEqual(oNos);
    expect(mNos).toContain(orderNo);
    const ownerBk = await get('/bookings', admin);
    const monaBk = await get('/bookings', mona);
    expect(monaBk.status).toBe(200);
    const oBk = (ownerBk.body as unknown as { bookingNumber: string }[])
      .map((b) => b.bookingNumber)
      .sort();
    const mBk = (monaBk.body as unknown as { bookingNumber: string }[])
      .map((b) => b.bookingNumber)
      .sort();
    expect(mBk.length).toBeGreaterThan(0);
    expect(mBk).toEqual(oBk);
    expect(mBk).toContain(bookingNo);
  });

  it('F16: dashboard counters show real numbers for منى, users hidden (null)', async () => {
    const ownerOrders = await get('/orders', admin);
    const ownerBk = await get('/bookings', admin);
    const { status, body } = await get(
      '/admin/reports/dashboard-counters',
      mona,
    );
    expect(status).toBe(200);
    expect(body.orders).toBe((ownerOrders.body as unknown as unknown[]).length);
    // F32 integration fix: the dashboard bookings counter is ACTIVE
    // bookings only (status <> 'cancelled') — the same rule as the
    // bookings-counts report — while GET /bookings lists every booking
    // including cancelled ones. Compare against the active subset, not
    // the raw list length (12 total vs 6 active on the merged tree).
    const activeBk = (ownerBk.body as unknown as { status: string }[]).filter(
      (b) => b.status !== 'cancelled',
    );
    expect(body.bookings).toBe(asArray(activeBk).length);
    expect(body.users).toBeNull();
  });

  it('read-only منى cannot write orders or open owner-only surfaces', async () => {
    expect(
      (
        await req('PATCH', `/orders/${orderId}/status`, mona, {
          status: 'confirmed',
        })
      ).status,
    ).toBe(403);
    expect(
      (await req('POST', `/orders/${orderId}/cancel`, mona, {})).status,
    ).toBe(403);
    expect((await req('DELETE', `/orders/${orderId}`, mona)).status).toBe(403);
    expect((await get('/admin/audit-log', mona)).status).toBe(403);
    expect((await get('/ops/center', mona)).status).toBe(403);
    expect((await get('/tickets', mona)).status).toBe(403);
    expect((await get('/admin/roles', mona)).status).toBe(403);
    const fin = await get('/finance/report', mona);
    expect(fin.status).toBe(200);
    expect(fin.body.totals.count).toBe(0);
  });

  it('internal tasks: owner assigns to منى, she completes; she cannot create/reassign/others', async () => {
    const t = await req('POST', '/tasks', admin, {
      titleAr: 'مهمة اختبار موظفة الاستقبال',
      description: 'متابعة طلب عميل',
      sourceType: 'order',
      sourceId: orderId,
      assigneeId: monaUserId,
      priority: 'high',
    });
    if (![200, 201].includes(t.status))
      console.log('[diag] POST /tasks 400 body:', JSON.stringify(t.body));
    expect([200, 201]).toContain(t.status);
    const taskId = t.body.id;
    const mine = await get('/tasks', mona);
    expect(mine.status).toBe(200);
    expect(
      (mine.body as unknown as { id: string }[]).some((x) => x.id === taskId),
    ).toBe(true);
    const done = await req('PATCH', `/tasks/${taskId}`, mona, {
      status: 'done',
    });
    expect(done.status).toBe(200);
    expect(done.body.status).toBe('done');
    expect(
      (
        await req('POST', '/tasks', mona, {
          titleAr: 'مهمة ممنوعة',
          sourceType: 'ops_issue',
        })
      ).status,
    ).toBe(403);
    const other = await req('POST', '/tasks', admin, {
      titleAr: 'مهمة لغير منى',
      sourceType: 'ops_issue',
    });
    expect(
      (
        await req('PATCH', `/tasks/${other.body.id}`, mona, {
          status: 'done',
        })
      ).status,
    ).toBe(403);
    expect(
      (await req('PATCH', `/tasks/${taskId}`, mona, { assigneeId: monaUserId }))
        .status,
    ).toBe(403);
    expect((await req('DELETE', `/tasks/${taskId}`, admin)).status).toBe(404);
    expect(
      (await req('DELETE', `/admin/company-tasks/${taskId}`, mona)).status,
    ).toBe(403);
  });

  it('support handling + D4: tickets accept DN- numbers; support lists/replies/assigns', async () => {
    const deps = await get('/admin/departments', admin);
    const supportDep = (
      deps.body as unknown as { id: string; nameAr: string }[]
    ).find((d) => d.nameAr === 'الدعم الفني')!;
    expect(supportDep).toBeTruthy();
    const phone = freshPhone();
    const mk = await req('POST', '/admin/employees/with-user', admin, {
      fullName: 'موظف دعم اختبار عام',
      phone,
      jobTitle: 'موظف دعم',
      departmentId: supportDep.id,
    });
    expect([200, 201]).toContain(mk.status);
    const temp = mk.body.tempPassword;
    expect(temp).toMatch(/^Diarb-Temp-/);
    const users = await get('/admin/users', admin);
    const user = (
      users.body as unknown as { phone: string; id: string }[]
    ).find((u) => u.phone === phone)!;
    const asg = await req(
      'POST',
      `/admin/users/${user.id}/assign-role`,
      admin,
      { customRoleId: 'role-support' },
    );
    expect([200, 201]).toContain(asg.status);
    expect(asg.body.customRoleName).toBe('role-support');
    const login = await req('POST', '/auth/login', undefined, {
      phone,
      password: temp,
    });
    expect([200, 201]).toContain(login.status);
    const ch = await req('POST', '/auth/change-password', login.body.token, {
      currentPassword: temp,
      newPassword: 'SupTest123',
    });
    expect([200, 201]).toContain(ch.status);
    const relogin = await req('POST', '/auth/login', undefined, {
      phone,
      password: 'SupTest123',
    });
    expect([200, 201]).toContain(relogin.status);
    const sup = relogin.body.token;
    const perms = await get('/auth/permissions', sup);
    const supPerms = [...((perms.body.permissions as string[]) ?? [])].sort();
    const roles = await get('/admin/roles', admin);
    const expected = [
      ...(
        roles.body as unknown as { name: string; permissions: string[] }[]
      ).find((r) => r.name === 'role-support')!.permissions,
    ].sort();
    expect(supPerms).toEqual(expected);
    expect((await get('/tickets', sup)).status).toBe(200);
    // D4: the ticket is filed by the order's owner; DN- resolves.
    const tk = await req('POST', '/tickets', customer, {
      title: 'استفسار عن طلب',
      message: 'عميل يسأل عن طلبه',
      orderId: orderNo,
    });
    expect([200, 201]).toContain(tk.status);
    expect(tk.body.orderId).toBe(orderId);
    const tkId = tk.body.id;
    const tkLower = await req('POST', '/tickets', customer, {
      title: 'حالة صغيرة',
      message: 'x',
      orderId: orderNo.toLowerCase(),
    });
    expect([200, 201]).toContain(tkLower.status);
    const badBk = await req('POST', '/tickets', customer, {
      title: 'رقم خاطئ',
      message: 'x',
      orderId: bookingNo,
    });
    expect(badBk.status).toBe(400);
    const missing = await req('POST', '/tickets', customer, {
      title: 'غير موجود',
      message: 'x',
      orderId: 'DN-UNKNOWN123',
    });
    expect(missing.status).toBe(404);
    // Staff cannot file an order-linked ticket for someone else's order.
    const staffTk = await req('POST', '/tickets', sup, {
      title: 'نيابة عن عميل',
      message: 'x',
      orderId: orderNo,
    });
    expect(staffTk.status).toBe(403);
    const rep = await req('POST', `/tickets/${tkId}/replies`, sup, {
      body: 'جارٍ المتابعة مع التاجر',
    });
    expect([200, 201]).toContain(rep.status);
    const asgTk = await req('POST', `/tickets/${tkId}/assign`, sup, {
      assigneeId: monaUserId,
    });
    expect([200, 201]).toContain(asgTk.status);
    const st = await req('PATCH', `/tickets/${tkId}/status`, sup, {
      status: 'in_progress',
    });
    expect(st.status).toBe(200);
  }, 60000);

  it('accountant reads dues + approvals but cannot confirm receipts', async () => {
    const phone = freshPhone();
    const mk = await req('POST', '/admin/employees/with-user', admin, {
      fullName: 'محاسب اختبار عام أول',
      phone,
      jobTitle: 'محاسب',
    });
    expect([200, 201]).toContain(mk.status);
    const temp = mk.body.tempPassword;
    const users = await get('/admin/users', admin);
    const user = (
      users.body as unknown as { phone: string; id: string }[]
    ).find((u) => u.phone === phone)!;
    await req('POST', `/admin/users/${user.id}/assign-role`, admin, {
      customRoleId: 'role-accountant',
    });
    const login = await req('POST', '/auth/login', undefined, {
      phone,
      password: temp,
    });
    expect([200, 201]).toContain(login.status);
    await req('POST', '/auth/change-password', login.body.token, {
      currentPassword: temp,
      newPassword: 'AccTest123',
    });
    const relogin = await req('POST', '/auth/login', undefined, {
      phone,
      password: 'AccTest123',
    });
    const acc = relogin.body.token;
    expect((await get('/admin/reports/dues', acc)).status).toBe(200);
    const appr = await get('/finance/approvals', acc);
    expect(appr.status).toBe(200);
    expect(Array.isArray(appr.body)).toBe(true);
    expect(
      (await req('POST', `/orders/${orderId}/confirm-receipt`, acc, {})).status,
    ).toBe(403);
  }, 60000);

  it('F12: audit log records منى sign-in + staff actions with name and Cairo time', async () => {
    const { status, body } = await get('/admin/audit-log', admin);
    expect(status).toBe(200);
    const rows = asArray(body);
    const logins = asArray(rows).filter(
      (r) => r.action === 'user.login' && r.actorName === 'منى عبد الله',
    );
    expect(asArray(logins).length).toBeGreaterThanOrEqual(1);
    console.log('[diag] F12 logins[0]:', JSON.stringify(asArray(logins)[0]));
    expect(asArray(logins)[0].actorRole).toBeTruthy();
    expect(asArray(logins)[0].createdAtCairo).toBeTruthy();
    expect(
      asArray(rows).some((r) => r.action === 'task.assigned' && r.actorName),
    ).toBe(true);
    expect(
      asArray(rows).some(
        (r) =>
          r.action === 'user.role_assigned' &&
          (r.details as { customRoleName?: string })?.customRoleName ===
            'role-support',
      ),
    ).toBe(true);
    const appr = await get('/finance/approvals', admin);
    expect(appr.status).toBe(200);
    const staffRows = asArray(appr.body).filter((r) => r.actorName);
    expect(asArray(staffRows).length).toBeGreaterThanOrEqual(1);
    expect(asArray(staffRows)[0].time).toBeTruthy();
  });

  afterAll(async () => {
    // Leave the platform tidy: cancel the test order as its customer.
    await req('POST', `/orders/${orderId}/cancel`, customer, {
      reason: 'employee-deep cleanup',
    });
  });
});
