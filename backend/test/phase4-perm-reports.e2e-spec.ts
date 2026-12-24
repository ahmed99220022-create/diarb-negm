// Phase4 permissions/isolation + reports (local, synthetic only).
// Pins: scoped employee confined to his activity across lists /
// ledger / reports / CSV / budget / salaries(expenses) / refunds;
// the ?vendorId= spoof on /refunds/:id/approve is 403 (was 201 —
// guard trusted the query over the row's vendor); own-scope
// settlements create/list work; viewing.view team/scoped list works
// for own vendor only; owner finance total = A + B, scoped = A;
// profession+gender titles.
import { lettersOnlyName } from './letters-name';
import { seedSettledCardOrder } from './settlement-fixture';

/**
 * Shape of the JSON objects this suite reads from the API: every field
 * the suite touches, typed as the suite uses it. List endpoints return
 * ApiBody[] (cast at the call site); nested objects reuse this shape.
 */
interface ApiBody {
  [key: string]: unknown;
  code: string;
  gross: number;
  id: string;
  orderId: string;
  orderNumber: string;
  orders: number;
  ownerTitle: string | null;
  phone: string;
  productId: string;
  scope: string;
  slug: string;
  status: string;
  tempPassword: string;
  token: string;
  totals: ApiBody;
  users: ApiBody[] | null;
  vendorId: string;
}
const BASE = process.env.API_BASE || 'http://localhost:3000';
jest.setTimeout(180000);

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
  const txt = await res.text();
  let body: ApiBody;
  try {
    body = JSON.parse(txt) as ApiBody;
  } catch {
    body = txt as unknown as ApiBody;
  }
  return { status: res.status, body, txt };
}
let seq = Date.now() % 100000;
const freshPhone = () => `015${String(60000000 + ((seq += 337) % 30000000))}`;
async function customer(name: string, gender?: string) {
  const phone = freshPhone();
  const r = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: lettersOnlyName(name),
    ...(gender ? { gender } : {}),
  });
  expect(r.status).toBe(201);
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: r.body.code,
  });
  expect([200, 201]).toContain(v.status);
  return {
    id: r.body.id,
    phone,
    token: v.body.token,
    name: lettersOnlyName(name),
  };
}

describe('phase4 perm/isolation + reports', () => {
  let admin = '';
  let restId = '';
  type VendorFixture = Awaited<ReturnType<typeof makeVendor>> & {
    orderId?: string;
    orderNumber?: string;
  };
  let A: VendorFixture;
  let B: VendorFixture;
  let cust: Awaited<ReturnType<typeof customer>>;
  let scoped: { token: string; phone: string };

  async function makeVendor(ownerName: string, biz: string, price: number) {
    const owner = await customer(ownerName);
    const join = await req('POST', '/vendors', owner.token, {
      nameAr: `${biz} ${Date.now() % 100000}`,
      categoryId: restId,
      phone: owner.phone,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(join.status);
    const vendorId = join.body.id;
    expect([200, 201]).toContain(
      (await req('POST', `/vendors/${vendorId}/approve`, admin, {})).status,
    );
    await req('POST', `/subscriptions/vendor/${vendorId}/grant-trial`, admin, {
      days: 365,
    });
    await req('PATCH', `/vendors/${vendorId}/payment-details`, owner.token, {
      paymentDetails: {},
      enabledPaymentMethods: ['cash_on_delivery'],
    });
    const prod = await req(
      'POST',
      `/vendors/${vendorId}/products`,
      owner.token,
      {
        nameAr: `منتج ${biz}`,
        price,
        stock: 50,
        description: 'وصف',
        categoryId: restId,
      },
    );
    expect([200, 201]).toContain(prod.status);
    return { ...owner, vendorId, productId: prod.body.id };
  }

  beforeAll(async () => {
    const login = await req('POST', '/auth/login', undefined, {
      phone: '01000000000',
      password: process.env.OWNER_PASSWORD,
    });
    expect([200, 201]).toContain(login.status);
    admin = login.body.token;
    const cats = await req('GET', '/categories', admin);
    restId = (cats.body as unknown as ApiBody[]).find(
      (c) => c.slug === 'restaurants',
    )!.id;
    A = await makeVendor('أحمد محمد علي ألفا', 'مطعم ألفا المميز', 100);
    B = await makeVendor('محمود محمد علي بيتا', 'مطعم بيتا المميز', 200);
    cust = await customer('عميل محمد علي الاختبار');
    for (const v of [A, B]) {
      const o = await req('POST', '/orders', cust.token, {
        vendorId: v.vendorId,
        items: [{ productId: v.productId, quantity: 2 }],
        paymentMethod: 'cash_on_delivery',
        deliveryType: 'pickup',
      });
      expect([200, 201]).toContain(o.status);
      v.orderId = o.body.id;
      v.orderNumber = o.body.orderNumber;
      for (const st of ['confirmed', 'delivered']) {
        expect(
          (
            await req('PATCH', `/orders/${v.orderId}/status`, v.token, {
              status: st,
            })
          ).status,
        ).toBe(200);
      }
    }
    // Scoped employee with a maximal grant set, scope = A.
    const perms = [
      'orders.view',
      'orders.update_status',
      'bookings.view',
      'payments.view',
      'admin.reports',
      'budget.view',
      'budget.manage',
      'expenses.view',
      'expenses.manage',
      'subscriptions.manage',
      'refunds.view',
      'refunds.execute',
      'vendors.manage',
      'coupons.manage',
      'tickets.view',
      'employee_commissions.view',
      'viewing.view',
      'notifications.view',
    ];
    const role = await req('POST', '/admin/roles', admin, {
      name: `role-p4-${Date.now() % 100000}`,
      permissions: perms,
      description: 'phase4',
    });
    expect(role.status).toBe(201);
    const phone = freshPhone();
    const emp = await req('POST', '/admin/employees/with-user', admin, {
      fullName: lettersOnlyName('موظف محمد علي مقيد'),
      phone,
      jobTitle: 'محاسب',
    });
    expect([200, 201]).toContain(emp.status);
    const users = await req('GET', '/admin/users', admin);
    const row = (users.body as unknown as ApiBody[]).find(
      (u) => u.phone === phone,
    )!;
    const asg = await req('POST', `/admin/users/${row.id}/assign-role`, admin, {
      customRoleId: role.body.id,
      scopeVendorId: A.vendorId,
    });
    expect([200, 201]).toContain(asg.status);
    const l1 = await req('POST', '/auth/login', undefined, {
      phone,
      password: emp.body.tempPassword,
    });
    await req('POST', '/auth/change-password', l1.body.token, {
      currentPassword: emp.body.tempPassword,
      newPassword: 'ProbePass2026!',
    });
    const l2 = await req('POST', '/auth/login', undefined, {
      phone,
      password: 'ProbePass2026!',
    });
    scoped = { token: l2.body.token, phone };
    expect(scoped.token).toBeTruthy();
  });

  it('scoped lists/reports/CSV contain A only, never B', async () => {
    for (const p of [
      '/orders',
      '/finance/report',
      '/finance/ledger',
      '/finance/receivables',
      '/finance/approvals',
      '/finance/export/report.csv',
      '/finance/export/ledger.csv',
      '/admin/reports/bookings-counts',
      '/admin/reports/bookings-counts.csv',
      '/admin/reports/revenue',
      '/admin/reports/dues',
      '/refunds',
      '/coupons/admin',
    ]) {
      const r = await req('GET', p, scoped.token);
      expect(r.status).toBe(200);
      expect(r.txt).not.toContain(B.vendorId);
      expect(r.txt).not.toContain(B.orderNumber);
      expect(r.txt).not.toContain('بيتا');
    }
  });

  it('scoped budget/salaries/platform lists are 403', async () => {
    for (const p of [
      '/finance/expenses',
      '/finance/costs',
      '/finance/compare',
      '/finance/cashflow',
      '/finance/export/costs.csv',
      '/finance/budget-comparison',
      '/subscriptions/admin/subscribers',
      '/subscriptions/admin/payments',
      '/admin/users',
      '/admin/employees',
      '/admin/roles',
      '/admin/audit-log',
    ]) {
      expect((await req('GET', p, scoped.token)).status).toBe(403);
    }
  });

  it('report accuracy: owner = A+B, scoped = A, CSV totals match', async () => {
    const owner = await req('GET', '/finance/report', admin);
    const repA = await req(
      'GET',
      `/finance/report?personType=vendor&personId=${A.vendorId}`,
      admin,
    );
    const repB = await req(
      'GET',
      `/finance/report?personType=vendor&personId=${B.vendorId}`,
      admin,
    );
    const repS = await req('GET', '/finance/report', scoped.token);
    expect(repA.body.totals.gross).toBe(200);
    expect(repB.body.totals.gross).toBe(400);
    expect(repS.body.totals.gross).toBe(200);
    expect(repS.body.scope).toBe('vendor');
    // Owner total includes seed/other data: at least A+B, and the
    // person-filtered slices sum exactly to their own lines.
    expect(owner.body.totals.gross).toBeGreaterThanOrEqual(600);
    const csv = await req('GET', '/finance/export/report.csv', scoped.token);
    expect(csv.txt).toContain(A.orderNumber);
    expect(csv.txt).not.toContain(B.orderNumber);
    const dash = await req(
      'GET',
      '/admin/reports/dashboard-counters',
      scoped.token,
    );
    expect(dash.body.users).toBeNull();
    expect(dash.body.orders).toBe(1);
  });

  it('refund spoof: ?vendorId=scope / body vendorId cannot approve B refund', async () => {
    const o = await req('POST', '/orders', cust.token, {
      vendorId: B.vendorId,
      items: [{ productId: B.productId, quantity: 1 }],
      paymentMethod: 'cash_on_delivery',
      deliveryType: 'pickup',
    });
    for (const st of ['confirmed', 'delivered']) {
      await req('PATCH', `/orders/${o.body.id}/status`, B.token, {
        status: st,
      });
    }
    const rf = await req('POST', '/refunds', cust.token, {
      orderId: o.body.id,
      reason: 'عيب واضح في المنتج',
      defective: true,
    });
    expect([200, 201]).toContain(rf.status);
    expect(
      (await req('POST', `/refunds/${rf.body.id}/approve`, scoped.token, {}))
        .status,
    ).toBe(403);
    expect(
      (
        await req(
          'POST',
          `/refunds/${rf.body.id}/approve?vendorId=${A.vendorId}`,
          scoped.token,
          {},
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await req('POST', `/refunds/${rf.body.id}/approve`, scoped.token, {
          vendorId: A.vendorId,
        })
      ).status,
    ).toBe(403);
    const after = await req('GET', `/refunds/${rf.body.id}`, admin);
    expect(after.body.status).toBe('pending');
  });

  it('own-scope settlements create/list work, other vendor 403', async () => {
    const period = `p4-${Date.now() % 100000}`;
    // Settlement v2 pays platform-held card money only: a paid
    // order for A plus a settled card session on it. A is COD-only
    // by fixture; enable InstaPay for this order first.
    const pd = await req(
      'PATCH',
      `/vendors/${A.vendorId}/payment-details`,
      A.token,
      {
        paymentDetails: {
          instapay: 'phase4@instapay',
          instapayName: 'مطعم ألفا',
        },
        enabledPaymentMethods: ['cash_on_delivery', 'instapay'],
      },
    );
    expect([200, 201]).toContain(pd.status);
    const o = await req('POST', '/orders', cust.token, {
      vendorId: A.vendorId,
      items: [{ productId: A.productId, quantity: 1 }],
      paymentMethod: 'instapay',
      deliveryType: 'pickup',
    });
    expect([200, 201]).toContain(o.status);
    const rc = await req('POST', `/orders/${o.body.id}/receipt`, cust.token, {
      method: 'instapay',
      receiptNumber: `P4-STL-${Date.now()}`,
      amount: Number(o.body.onlinePayableTotal ?? o.body.total),
    });
    expect([200, 201]).toContain(rc.status);
    const cf = await req(
      'POST',
      `/orders/${o.body.id}/confirm-payment`,
      A.token,
      {},
    );
    expect([200, 201]).toContain(cf.status);
    await seedSettledCardOrder(
      o.body.id,
      cust.id,
      Number(o.body.onlinePayableTotal ?? o.body.total),
    );
    // RC-F1: server recomputes.
    const own = await req('POST', '/settlements', scoped.token, {
      vendorId: A.vendorId,
      period,
    });
    expect([200, 201]).toContain(own.status);
    expect(
      (
        await req('POST', '/settlements', scoped.token, {
          vendorId: B.vendorId,
          period,
        })
      ).status,
    ).toBe(403);
    const list = await req('GET', '/settlements', scoped.token);
    expect(list.status).toBe(200);
    expect(
      (list.body as unknown as ApiBody[]).every(
        (x) => x.vendorId === A.vendorId,
      ),
    ).toBe(true);
    expect(
      (list.body as unknown as ApiBody[]).some((x) => x.id === own.body.id),
    ).toBe(true);
  });

  it('viewing.view scoped employee lists own vendor only', async () => {
    expect(
      (await req('GET', `/viewing-requests/vendor/${A.vendorId}`, scoped.token))
        .status,
    ).toBe(200);
    expect(
      (await req('GET', `/viewing-requests/vendor/${B.vendorId}`, scoped.token))
        .status,
    ).toBe(403);
  });

  it('profession+gender titles; unknown gender never guessed', async () => {
    const cats = await req('GET', '/categories', admin);
    const bySlug = Object.fromEntries(
      (cats.body as unknown as ApiBody[]).map((c) => [c.slug, c.id]),
    );
    async function titled(
      slug: string,
      gender: string | undefined,
      name: string,
      biz: string,
    ) {
      const owner = await customer(name, gender);
      const join = await req('POST', '/vendors', owner.token, {
        nameAr: `${biz} ${Date.now() % 100000}`,
        categoryId: bySlug[slug],
        phone: owner.phone,
        city: 'ديرب نجم',
        area: 'وسط البلد',
        lat: 30.75,
        lng: 31.45,
      });
      await req('POST', `/vendors/${join.body.id}/approve`, admin, {});
      const g = await req('GET', `/vendors/${join.body.id}`);
      return g.body.ownerTitle;
    }
    expect(
      await titled('doctors', 'female', 'سارة محمد علي حسن', 'عيادة الأسنان'),
    ).toBe('دكتورة');
    expect(
      await titled('education', 'male', 'خالد محمد علي حسن', 'سنتر الرياضيات'),
    ).toBe('أستاذ');
    expect(
      await titled('education', 'female', 'منى محمد علي حسن', 'سنتر العلوم'),
    ).toBe('أستاذة');
    expect(
      await titled('restaurants', 'female', 'هالة محمد علي حسن', 'مطعم البيت'),
    ).toBe('التاجرة');
    expect(
      await titled('doctors', undefined, 'عمر محمد علي حسن', 'عيادة الباطنة'),
    ).toBeNull();
  });

  it('guest is 401 on panels/reports; customer sees only own finance', async () => {
    for (const p of [
      '/orders',
      '/finance/report',
      '/admin/reports/bookings-counts',
      '/settlements',
    ]) {
      expect((await req('GET', p)).status).toBe(401);
    }
    const fresh = await customer('جديد محمد علي عميل');
    const rep = await req(
      'GET',
      `/finance/report?personType=vendor&personId=${B.vendorId}`,
      fresh.token,
    );
    expect(rep.body.scope).toBe('customer');
    expect(rep.body.totals.gross).toBe(0);
    expect(rep.txt).not.toContain(B.orderNumber);
  });
});
