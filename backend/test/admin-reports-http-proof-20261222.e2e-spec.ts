// Admin-reports HTTP proof (2026-12-22, synthetic only, disposable CI).
// Six routes: revenue + bookings-counts, each JSON/CSV/XLSX, on a
// migrated schema (DB_SYNCHRONIZE=false) at a head carrying the
// retention-guard fix 3d8cf760. Roles: owner, employee WITH
// admin.reports (unscoped), employee scoped to vendor A, employee
// WITHOUT admin.reports, vendor, customer, guest. Numbers are pinned
// exactly under ?vendorId= filters (seed data cannot pollute them)
// and totals must equal the sum of detail rows unfiltered. Scoped
// employee must never see vendor B in any of the six payloads.
import { lettersOnlyName } from './letters-name';

interface Row {
  vendorId: string;
  vendorName: string;
  bookings: number;
  orders: number;
  revenue: number;
  commissions: number;
  refunds: number;
  refundsOwed: number;
  pendingOwed: number;
  netDue?: number;
}
interface Totals {
  bookings: number;
  orders: number;
  revenue: number;
  commissions: number;
  refunds: number;
  refundsOwed: number;
  pendingOwed: number;
  netDue?: number;
}
interface Body {
  [key: string]: unknown;
  id: string;
  code: string;
  slug: string;
  tempPassword: string;
  token: string;
  phone: string;
  total: number;
  ordersTotal: number;
  ordersCancelled: number;
  bySection: Record<string, number>;
  rows: Row[];
  byVendor: Row[];
  totals: Totals;
  today: { revenue: number; orders: number; bookings: number };
  all: { revenue: number; orders: number; bookings: number };
  deletedRetention: number;
  windows: {
    all: { orders: number; bookings: number; refunds: number };
  };
}

const BASE = process.env.API_BASE || 'http://127.0.0.1:3000';
const PROBE_PW = process.env.PROBE_PASSWORD || '';
const OWNER_PW = process.env.OWNER_PASSWORD || '';
jest.setTimeout(240000);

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
  const buf = Buffer.from(await res.arrayBuffer());
  const txt = buf.toString('utf8');
  let body = {} as Body;
  try {
    body = JSON.parse(txt) as Body;
  } catch {
    body = {} as Body;
  }
  return {
    status: res.status,
    body,
    txt,
    buf,
    ctype: res.headers.get('content-type') || '',
    disposition: res.headers.get('content-disposition') || '',
  };
}

let seq = Date.now() % 100000;
const freshPhone = () => `015${String(62000000 + ((seq += 337) % 30000000))}`;

async function customer(name: string) {
  const phone = freshPhone();
  const r = await req('POST', '/auth/register', undefined, {
    phone,
    password: PROBE_PW,
    fullName: lettersOnlyName(name),
  });
  expect(r.status).toBe(201);
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: r.body.code,
  });
  expect([200, 201]).toContain(v.status);
  return { id: r.body.id, phone, token: v.body.token || r.body.token };
}

const SIX = [
  '/admin/reports/revenue',
  '/admin/reports/revenue.csv',
  '/admin/reports/revenue.xlsx',
  '/admin/reports/bookings-counts',
  '/admin/reports/bookings-counts.csv',
  '/admin/reports/bookings-counts.xlsx',
];
const sum = (rows: Row[], k: keyof Totals) =>
  Math.round(rows.reduce((a, r) => a + Number(r[k] ?? 0), 0) * 100) / 100;

describe('admin-reports six routes HTTP proof', () => {
  const tag = String(Date.now() % 100000);
  const nameA = `مطعم ألفا تقرير ${tag}`;
  const nameB = `مطعم بيتا تقرير ${tag}`;
  let admin = '';
  let restId = '';
  let A: { vendorId: string; productId: string; token: string };
  let B: { vendorId: string; productId: string; token: string };
  let cust: { token: string };
  let empWith = '';
  let empScoped = '';
  let empWithout = '';

  async function makeVendor(ownerName: string, biz: string, price: number) {
    const owner = await customer(ownerName);
    const join = await req('POST', '/vendors', owner.token, {
      nameAr: biz,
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
    return { vendorId, productId: prod.body.id, token: owner.token };
  }

  async function makeEmployee(
    label: string,
    permissions: string[],
    scopeVendorId?: string,
  ) {
    const role = await req('POST', '/admin/roles', admin, {
      name: `role-arh-${label}-${tag}`,
      permissions,
      description: 'admin-reports http proof',
    });
    expect(role.status).toBe(201);
    const phone = freshPhone();
    const emp = await req('POST', '/admin/employees/with-user', admin, {
      fullName: lettersOnlyName(`موظف محمد علي ${label}`),
      phone,
      jobTitle: 'محاسب',
    });
    expect([200, 201]).toContain(emp.status);
    const users = await req('GET', '/admin/users', admin);
    const row = (users.body as unknown as Body[]).find(
      (u) => u.phone === phone,
    );
    expect(row).toBeTruthy();
    const asg = await req(
      'POST',
      `/admin/users/${row!.id}/assign-role`,
      admin,
      {
        customRoleId: role.body.id,
        ...(scopeVendorId ? { scopeVendorId } : {}),
      },
    );
    expect([200, 201]).toContain(asg.status);
    const l1 = await req('POST', '/auth/login', undefined, {
      phone,
      password: emp.body.tempPassword,
    });
    expect([200, 201]).toContain(l1.status);
    await req('POST', '/auth/change-password', l1.body.token, {
      currentPassword: emp.body.tempPassword,
      newPassword: PROBE_PW,
    });
    const l2 = await req('POST', '/auth/login', undefined, {
      phone,
      password: PROBE_PW,
    });
    expect([200, 201]).toContain(l2.status);
    expect(l2.body.token).toBeTruthy();
    return l2.body.token;
  }

  beforeAll(async () => {
    expect(PROBE_PW.length).toBeGreaterThan(8);
    expect(OWNER_PW.length).toBeGreaterThan(8);
    const login = await req('POST', '/auth/login', undefined, {
      phone: '01000000000',
      password: OWNER_PW,
    });
    expect([200, 201]).toContain(login.status);
    admin = login.body.token;
    const cats = await req('GET', '/categories', admin);
    restId = (cats.body as unknown as Body[]).find(
      (c) => c.slug === 'restaurants',
    )!.id;
    A = await makeVendor('أحمد محمد علي ألفا', nameA, 100);
    B = await makeVendor('محمود محمد علي بيتا', nameB, 200);
    cust = await customer('عميل محمد علي الاختبار');
    // A: 2 x 100 = 200 delivered COD. B: 2 x 200 = 400 delivered COD.
    for (const v of [A, B]) {
      const o = await req('POST', '/orders', cust.token, {
        vendorId: v.vendorId,
        items: [{ productId: v.productId, quantity: 2 }],
        paymentMethod: 'cash_on_delivery',
        deliveryType: 'pickup',
      });
      expect([200, 201]).toContain(o.status);
      for (const st of ['confirmed', 'delivered']) {
        expect(
          (
            await req('PATCH', `/orders/${o.body.id}/status`, v.token, {
              status: st,
            })
          ).status,
        ).toBe(200);
      }
    }
    empWith = await makeEmployee('صلاحية', ['admin.reports', 'orders.view']);
    empScoped = await makeEmployee(
      'مقيد',
      ['admin.reports', 'orders.view', 'bookings.view'],
      A.vendorId,
    );
    empWithout = await makeEmployee('بدون', ['orders.view', 'bookings.view']);
  });

  it('owner: revenue filtered A/B exact, totals = detail sum', async () => {
    for (const [v, rev] of [
      [A, 200],
      [B, 400],
    ] as const) {
      const r = await req(
        'GET',
        `/admin/reports/revenue?vendorId=${v.vendorId}`,
        admin,
      );
      expect(r.status).toBe(200);
      const row = r.body.byVendor.find((x) => x.vendorId === v.vendorId);
      expect(row).toBeTruthy();
      expect(row!.revenue).toBe(rev);
      expect(row!.orders).toBe(1);
      expect(row!.bookings).toBe(0);
      expect(row!.refunds).toBe(0);
      expect(r.body.totals.revenue).toBe(rev);
      expect(r.body.totals.orders).toBe(1);
      expect(r.body.all.revenue).toBe(rev);
      expect(r.body.all.orders).toBe(1);
      expect(r.body.today.revenue).toBe(rev);
      // no other vendor leaks into a filtered report
      const other = v === A ? B : A;
      expect(r.txt).not.toContain(other.vendorId);
    }
    const all = await req('GET', '/admin/reports/revenue', admin);
    expect(all.status).toBe(200);
    for (const k of [
      'revenue',
      'orders',
      'bookings',
      'commissions',
      'refunds',
      'refundsOwed',
      'pendingOwed',
    ] as const) {
      expect(all.body.totals[k]).toBe(sum(all.body.byVendor, k));
    }
    const aRow = all.body.byVendor.find((x) => x.vendorId === A.vendorId);
    const bRow = all.body.byVendor.find((x) => x.vendorId === B.vendorId);
    expect(aRow!.revenue + bRow!.revenue).toBe(600);
  });

  it('owner: bookings-counts filtered exact + headline == totals', async () => {
    for (const [v, rev] of [
      [A, 200],
      [B, 400],
    ] as const) {
      const r = await req(
        'GET',
        `/admin/reports/bookings-counts?vendorId=${v.vendorId}`,
        admin,
      );
      expect(r.status).toBe(200);
      expect(r.body.totals.orders).toBe(1);
      expect(r.body.totals.bookings).toBe(0);
      expect(r.body.totals.revenue).toBe(rev);
      expect(r.body.total).toBe(r.body.totals.bookings);
      expect(r.body.ordersTotal).toBe(r.body.totals.orders);
      expect(r.body.windows.all.orders).toBe(1);
      const row = r.body.rows.find((x) => x.vendorId === v.vendorId);
      expect(row!.revenue).toBe(rev);
      const other = v === A ? B : A;
      expect(r.txt).not.toContain(other.vendorId);
    }
    const all = await req('GET', '/admin/reports/bookings-counts', admin);
    expect(all.status).toBe(200);
    expect(all.body.total).toBe(all.body.totals.bookings);
    expect(all.body.ordersTotal).toBe(all.body.totals.orders);
    expect(Object.values(all.body.bySection).reduce((a, n) => a + n, 0)).toBe(
      all.body.total,
    );
    for (const k of ['revenue', 'orders', 'bookings', 'commissions'] as const) {
      expect(all.body.totals[k]).toBe(sum(all.body.rows, k));
    }
    // cross-report agreement on the same filtered set
    const rev = await req(
      'GET',
      `/admin/reports/revenue?vendorId=${A.vendorId}`,
      admin,
    );
    const cnt = await req(
      'GET',
      `/admin/reports/bookings-counts?vendorId=${A.vendorId}`,
      admin,
    );
    expect(cnt.body.totals.revenue).toBe(rev.body.totals.revenue);
    expect(cnt.body.totals.orders).toBe(rev.body.totals.orders);
    expect(cnt.body.totals.commissions).toBe(rev.body.totals.commissions);
  });

  it('owner: CSV exports match JSON numbers, filtered has no leak', async () => {
    const revCsv = await req(
      'GET',
      `/admin/reports/revenue.csv?vendorId=${A.vendorId}`,
      admin,
    );
    expect(revCsv.status).toBe(200);
    expect(revCsv.ctype).toContain('text/csv');
    expect(revCsv.txt).toContain(nameA);
    expect(revCsv.txt).toContain('200.00');
    expect(revCsv.txt).not.toContain(nameB);
    expect(revCsv.txt).not.toContain('400.00');
    const cntCsv = await req(
      'GET',
      `/admin/reports/bookings-counts.csv?vendorId=${B.vendorId}`,
      admin,
    );
    expect(cntCsv.status).toBe(200);
    expect(cntCsv.ctype).toContain('text/csv');
    expect(cntCsv.txt).toContain(nameB);
    expect(cntCsv.txt).toContain('400.00');
    expect(cntCsv.txt).not.toContain(nameA);
    expect(cntCsv.txt).not.toContain('200.00');
  });

  it('owner: XLSX exports are real zip bytes with matching numbers', async () => {
    for (const [path, name, other, money] of [
      [
        `/admin/reports/revenue.xlsx?vendorId=${A.vendorId}`,
        nameA,
        nameB,
        '200',
      ],
      [
        `/admin/reports/bookings-counts.xlsx?vendorId=${B.vendorId}`,
        nameB,
        nameA,
        '400',
      ],
    ] as const) {
      const r = await req('GET', path, admin);
      expect(r.status).toBe(200);
      expect(r.ctype).toContain('spreadsheetml');
      expect(r.disposition).toContain('.xlsx');
      expect(r.buf.subarray(0, 2).toString('latin1')).toBe('PK');
      expect(r.buf.length).toBeGreaterThan(1000);
      // ZIP-store xlsx: inline strings/numbers are plain in the bytes
      expect(r.txt).toContain(name);
      expect(r.txt).toContain(money);
      expect(r.txt).not.toContain(other);
    }
  });

  it('employee WITH admin.reports: all six 200, same filtered numbers', async () => {
    for (const p of SIX) {
      const r = await req('GET', `${p}?vendorId=${A.vendorId}`, empWith);
      expect(r.status).toBe(200);
      expect(r.txt).not.toContain(nameB);
    }
    const rev = await req(
      'GET',
      `/admin/reports/revenue?vendorId=${A.vendorId}`,
      empWith,
    );
    expect(rev.body.totals.revenue).toBe(200);
    const cnt = await req(
      'GET',
      `/admin/reports/bookings-counts?vendorId=${A.vendorId}`,
      empWith,
    );
    expect(cnt.body.totals.revenue).toBe(200);
    expect(cnt.body.totals.orders).toBe(1);
  });

  it('scoped employee: six routes show A only, B filter is 403', async () => {
    for (const p of SIX) {
      const r = await req('GET', p, empScoped);
      expect(r.status).toBe(200);
      expect(r.txt).not.toContain(B.vendorId);
      expect(r.txt).not.toContain(nameB);
      expect(r.txt).not.toContain('400.00');
      const spoof = await req('GET', `${p}?vendorId=${B.vendorId}`, empScoped);
      expect(spoof.status).toBe(403);
      expect(spoof.txt).not.toContain(nameB);
    }
    const rev = await req('GET', '/admin/reports/revenue', empScoped);
    expect(rev.body.totals.revenue).toBe(200);
    expect(rev.body.totals.orders).toBe(1);
    const cnt = await req('GET', '/admin/reports/bookings-counts', empScoped);
    expect(cnt.body.totals.revenue).toBe(200);
    expect(cnt.body.ordersTotal).toBe(1);
  });

  it('employee WITHOUT, vendor, customer: 403 on all six, no data', async () => {
    for (const [label, token] of [
      ['empWithout', empWithout],
      ['vendorA', A.token],
      ['vendorB', B.token],
      ['customer', cust.token],
    ] as const) {
      for (const p of SIX) {
        const r = await req('GET', p, token);
        if (r.status !== 403) {
          throw new Error(`${label} ${p} -> ${r.status} (want 403)`);
        }
        expect(r.txt).not.toContain(nameA);
        expect(r.txt).not.toContain(nameB);
        expect(r.txt).not.toContain(A.vendorId);
      }
    }
  });

  it('guest: 401 on all six, no data; bad vendor filter = zeros', async () => {
    for (const p of SIX) {
      const r = await req('GET', p);
      expect(r.status).toBe(401);
      expect(r.txt).not.toContain(nameA);
    }
    const none = await req(
      'GET',
      '/admin/reports/revenue?vendorId=00000000-0000-4000-8000-000000000000',
      admin,
    );
    expect(none.status).toBe(200);
    expect(none.body.totals.revenue).toBe(0);
    expect(none.body.totals.orders).toBe(0);
    const noneCnt = await req(
      'GET',
      '/admin/reports/bookings-counts?vendorId=00000000-0000-4000-8000-000000000000',
      admin,
    );
    expect(noneCnt.status).toBe(200);
    expect(noneCnt.body.totals.revenue).toBe(0);
    expect(noneCnt.body.ordersTotal).toBe(0);
  });

  it('retention sweep (synthetic READ=1d): owner rows never deleted', async () => {
    const r = await req('POST', '/notifications/cleanup-orphans', admin, {
      force: true,
      confirm: 'cleanup-orphans',
    });
    expect([200, 201]).toContain(r.status);
    expect(r.body.deletedRetention).toBeGreaterThanOrEqual(1);
    // Owner marker survival is asserted in SQL by the workflow step
    // after this spec (owner=1, money=1, customer-info=0).
  });
});
