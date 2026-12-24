// Service-booking cancel vs payment state (setSvcStatus task).
//
// Approved rules: vendor/owner/authorized employee cancels with a
// reason; a refund is only of money actually confirmed paid
// (product rules REFUNDS 2026-12-08; bookingConfirmedPaidAmount:
// a still-pending receipt confirms 0). So cancelling a booking
// whose receipt is pending is ALLOWED and must execute on the
// server with refund 0 — it is not blocked, and no money is
// invented. A confirmed-paid cancel refunds the real amount
// (full band >24h here, staff cancel auto-approves into the
// customer's per-vendor refund wallet). Unpaid cancels with
// refund 0. A second cancel is refused. Only the customer, the
// vendor owner, an employee with bookings.cancel, or the owner
// (admin) may cancel.
//
// Real HTTP against $API_BASE with a seeded DB, like the other
// e2e specs. The frontend half (the cancel actually reaching the
// server from setSvcStatus for every payment state) is executed
// by src/svc-cancel-paid-pending-frontend.spec.ts.
// Typed view of the JSON bodies this suite reads over HTTP: each
// field it touches, in the shape it is used as. The index
// signature keeps untouched fields as plain JSON values.
interface ApiRow {
  [key: string]:
    string | number | boolean | null | ApiRow | ApiRow[] | string[];
  amount: number;
  amountDueOnline: number;
  body: string;
  bookingId: string;
  cancel: string;
  code: string;
  id: string;
  items: ApiRow[];
  name: string;
  nameAr: string;
  not: string;
  paymentStatus: string;
  phone: string;
  random: string;
  receiptStatus: string;
  refund: ApiRow;
  rule: string;
  spec: ApiRow;
  status: string;
  token: string;
  totalPrice: number;
  ts: ApiRow;
  view: string;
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
  const body = (await res.json().catch(() => ({}))) as ApiRow;
  return { status: res.status, body };
}
const get = (path: string, token?: string) => req('GET', path, token);

function envPw(name: string): string {
  const pw = process.env[name];
  if (!pw) throw new Error(`${name} env var is required`);
  return pw;
}
async function login(phone: string, password: string): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password,
  });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token;
}

let seq = 0;
async function freshUser(label: string) {
  const phone = `010${String(Date.now()).slice(-8, -1)}${seq++ % 10}`;
  const suffix = Math.random().toString(36).slice(2, 8).replace(/[0-9]/g, 'x');
  const name = `مستخدم إلغاء خدمة ${label} ${suffix}`;
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: name,
  });
  expect(status).toBe(201);
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  expect([200, 201]).toContain(v.status);
  return { id: body.id, token: v.body.token, phone, name };
}

describe('svc booking cancel — paid+pending / confirmed / unpaid / duplicate / permissions', () => {
  let owner = '';
  let vTok = ''; // seeded restaurant vendor owner (01000000001)
  let vendor: ApiRow;
  let product: ApiRow;
  let customer: Awaited<ReturnType<typeof freshUser>>;

  // Unique date per booking: same customer+product+date+slot is a
  // duplicate and returns the earlier (possibly paid) booking.
  let daySeq = 0;
  const futureDate = () =>
    new Date(Date.now() + (10 + daySeq++) * 86400000)
      .toISOString()
      .slice(0, 10);

  async function svcBooking() {
    const { status, body } = await req(
      'POST',
      '/bookings/service',
      customer.token,
      {
        vendorId: vendor.id,
        productId: product.id,
        date: futureDate(),
        timeSlot: 'morning',
        paymentMethod: 'vodafone_cash',
        // Earlier tests leave refund wallet credit that would
        // auto-pay this booking in full (paymentStatus 'paid').
        useWalletCredit: false,
      },
    );
    expect([200, 201]).toContain(status);
    expect(body.id).toBeTruthy();
    return body;
  }
  async function submitReceipt(bk: ApiRow) {
    const rc = await req('POST', `/bookings/${bk.id}/receipt`, customer.token, {
      method: 'vodafone_cash',
      receiptNumber: `SVC-CANCEL-${Date.now()}-${seq++}`,
      amount: Number(bk.amountDueOnline ?? bk.totalPrice),
    });
    expect([200, 201]).toContain(rc.status);
    return rc.body;
  }
  async function myRefundFor(bookingId: string) {
    const { status, body } = await get('/refunds/mine', customer.token);
    expect(status).toBe(200);
    const rows = Array.isArray(body) ? body : (body.items ?? []);
    return rows.find((r: ApiRow) => r.bookingId === bookingId) as ApiRow;
  }

  beforeAll(async () => {
    owner = await login('01000000000', envPw('OWNER_PASSWORD'));
    vTok = await login('01000000001', envPw('SEED_DEFAULT_PASSWORD'));
    customer = await freshUser('عميل');
    const vendors = await get('/vendors');
    expect(vendors.status).toBe(200);
    vendor = (vendors.body as unknown as ApiRow[]).find((v) =>
      v.nameAr.includes('الشيف'),
    ) as ApiRow;
    expect(vendor).toBeTruthy();
    const prods = await get(`/vendors/${vendor.id}/products`);
    expect(prods.status).toBe(200);
    const chicken = (prods.body as unknown as ApiRow[]).find((p) =>
      p.nameAr.includes('فراخ'),
    ) as ApiRow;
    expect(chicken).toBeTruthy();
    // Service bookings book kind='service' products only (a physical
    // product 400s) — create the bookable service under the vendor.
    const svc = await req('POST', `/vendors/${vendor.id}/products`, vTok, {
      description: 'خدمة حجز اختبار إلغاء',
      nameAr: `خدمة اختبار إلغاء ${Date.now()}`,
      categoryId: chicken.categoryId,
      price: 120,
      stock: 99,
      kind: 'service',
    });
    expect([200, 201]).toContain(svc.status);
    product = svc.body;
  }, 120000);

  test('receipt pending (unconfirmed): vendor cancel executes, refund 0, no wallet money', async () => {
    const bk = await svcBooking();
    const after = await submitReceipt(bk);
    expect(after.receiptStatus).toBe('pending');
    // Staff cancel of a pending-receipt booking needs a reason.
    const noReason = await req('POST', `/bookings/${bk.id}/cancel`, vTok, {});
    expect(noReason.status).toBe(400);
    const { status, body } = await req(
      'POST',
      `/bookings/${bk.id}/cancel`,
      vTok,
      {
        reason: 'ألغى صاحب النشاط حجز الخدمة',
      },
    );
    expect([200, 201]).toContain(status);
    expect(body.status).toBe('cancelled');
    expect(Number(body.refund.amount)).toBe(0);
    expect(body.refund.rule).toBe('not_paid');
    const row = await myRefundFor(bk.id);
    expect(row).toBeTruthy();
    expect(Number(row.amount)).toBe(0);
    expect(row.status).toBe('rejected');
    // Duplicate cancel is refused, never a second refund.
    const again = await req('POST', `/bookings/${bk.id}/cancel`, vTok, {
      reason: 'ألغى صاحب النشاط حجز الخدمة',
    });
    expect(again.status).toBe(400);
  });

  test('paid + confirmed: vendor cancel refunds the actual confirmed amount, auto-approved', async () => {
    const bk = await svcBooking();
    await submitReceipt(bk);
    const conf = await req('POST', `/bookings/${bk.id}/confirm-payment`, vTok);
    expect([200, 201]).toContain(conf.status);
    expect(conf.body.paymentStatus).toBe('paid');
    expect(conf.body.receiptStatus).toBe('confirmed');
    const total = Number(bk.totalPrice);
    expect(total).toBeGreaterThan(0);
    const { status, body } = await req(
      'POST',
      `/bookings/${bk.id}/cancel`,
      vTok,
      {
        reason: 'ألغى صاحب النشاط حجز الخدمة',
      },
    );
    expect([200, 201]).toContain(status);
    expect(body.status).toBe('cancelled');
    expect(Number(body.refund.amount)).toBe(total); // >24h: full band
    expect(body.refund.status).toBe('approved');
    const row = await myRefundFor(bk.id);
    expect(row).toBeTruthy();
    expect(Number(row.amount)).toBe(total);
    expect(row.status).toBe('approved');
  });

  test('unpaid: customer cancels own booking, refund 0', async () => {
    const bk = await svcBooking();
    expect(bk.paymentStatus).not.toBe('paid');
    const { status, body } = await req(
      'POST',
      `/bookings/${bk.id}/cancel`,
      customer.token,
      {},
    );
    expect([200, 201]).toContain(status);
    expect(body.status).toBe('cancelled');
    expect(Number(body.refund.amount)).toBe(0);
  });

  test('permissions: stranger 403; owner (admin) can cancel a pending-receipt booking', async () => {
    const bk = await svcBooking();
    await submitReceipt(bk);
    const stranger = await freshUser('غريب');
    const denied = await req(
      'POST',
      `/bookings/${bk.id}/cancel`,
      stranger.token,
      {
        reason: 'محاولة غريب',
      },
    );
    expect(denied.status).toBe(403);
    const still = await get(`/bookings/${bk.id}`, vTok);
    expect(still.body.status).not.toBe('cancelled');
    const { status, body } = await req(
      'POST',
      `/bookings/${bk.id}/cancel`,
      owner,
      {
        reason: 'إلغاء من الإدارة',
      },
    );
    expect([200, 201]).toContain(status);
    expect(body.status).toBe('cancelled');
    expect(Number(body.refund.amount)).toBe(0);
  });

  test('permissions: employee with bookings.cancel can cancel; without it 403', async () => {
    async function invite(
      emp: Awaited<ReturnType<typeof freshUser>>,
      permissions: string[],
    ) {
      const inv = await req(
        'POST',
        `/vendors/${vendor.id}/team-invitations`,
        vTok,
        {
          name: emp.name,
          phone: emp.phone,
          role: 'staff',
          permissions,
        },
      );
      expect([200, 201]).toContain(inv.status);
      const acc = await req(
        'POST',
        `/team-invitations/${inv.body.id}/accept`,
        emp.token,
        {},
      );
      expect([200, 201]).toContain(acc.status);
    }
    const bk1 = await svcBooking();
    await submitReceipt(bk1);
    const empNo = await freshUser('موظف بلا صلاحية');
    await invite(empNo, ['bookings.view']);
    const denied = await req(
      'POST',
      `/bookings/${bk1.id}/cancel`,
      empNo.token,
      {
        reason: 'محاولة موظف بلا صلاحية إلغاء',
      },
    );
    expect(denied.status).toBe(403);

    const empYes = await freshUser('موظف مخوّل');
    await invite(empYes, ['bookings.view', 'bookings.cancel']);
    const { status, body } = await req(
      'POST',
      `/bookings/${bk1.id}/cancel`,
      empYes.token,
      {
        reason: 'ألغى الموظف المخوّل حجز الخدمة',
      },
    );
    expect([200, 201]).toContain(status);
    expect(body.status).toBe('cancelled');
    expect(Number(body.refund.amount)).toBe(0);
  });
});
