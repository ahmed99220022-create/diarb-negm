// فكرة 1 (أحمد 2026-12-10) — التحقق المالي الرقمي: موظف بصلاحياته
// ينفّذ فعليًا (تأكيد/رفض إيصال طلب، تأكيد إيصال حجز، تحديث حالة
// طلب، إعادة جدولة + إلغاء حجز مدفوع، تسوية استرداد)، وبعد كل خطوة
// تتقارن تقارير التاجر والموظف والمالك بصفوف القاعدة رقم برقم:
//   مبيعات مدفوعة / معلّق / مسترجع / عمولة / دفاتر اشتراك / كشوف.
// القاعدة تُقرأ مباشرة عبر IDEA1FIN_DB_URL (ستاك تجريبي خاص) —
// أي اختلاف بين تقرير وصفوفه = فشل صريح برقميه.
// تاجر واحد: نموذج both (اشتراك 300 + عمولة 10٪)، منتج/حجز 100.
import { lettersOnlyName } from './letters-name';
const BASE = process.env.API_BASE || 'http://localhost:3000';
jest.setTimeout(120000);
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { Client } = require('pg');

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
  return { status: res.status, body: body as any };
}
let seq = 0;
const freshPhone = () => `015${String(Date.now()).slice(-7)}${seq++ % 10}`;
const datePlus = (days: number) =>
  new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
const r2 = (n: number) => Math.round(Number(n) * 100) / 100;

describe('idea1 financial verification (employee work -> vendor reports)', () => {
  let admin = '';
  let cats: Record<string, string> = {};
  let owner: any;
  let vendor: any;
  let product: any;
  let customer: any;
  let emp: any;
  let empR: any; // empR: receipts only, no payments.view
  let db: any;
  const log: string[] = [];

  async function freshCustomer(name: string) {
    name = lettersOnlyName(name); // R61 letters-only fixture name
    const phone = freshPhone();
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
    return {
      id: r.body.id as string,
      phone,
      token: v.body.token as string,
      name,
    };
  }
  async function inviteAccept(who: any, permissions: string[]) {
    const inv = await req(
      'POST',
      `/vendors/${vendor.id}/team-invitations`,
      owner.token,
      {
        name: who.name,
        phone: who.phone,
        role: 'staff',
        permissions,
      },
    );
    expect([200, 201]).toContain(inv.status);
    const acc = await req(
      'POST',
      `/team-invitations/${inv.body.id}/accept`,
      who.token,
      {},
    );
    expect([200, 201]).toContain(acc.status);
  }
  async function q(sql: string, params: unknown[] = []) {
    const r = await db.query(sql, params);
    return r.rows[0];
  }

  /** نقطة تحقق: كل رقم تقرير مقابل صفوف القاعدة + المتوقع الصريح. */
  async function checkpoint(
    label: string,
    exp: {
      paidSales: number;
      paidCount: number;
      pending: number;
      pendingCount: number;
      commissionAccrued: number;
      commissionPaid: number;
      refundPending: number;
      refundSettledCustomer: number;
      revenueAll: number;
      ordersAll: number;
      bookingsAll: number;
    },
  ) {
    const vid = vendor.id;
    // --- صفوف القاعدة (مصدر الحقيقة) ---
    const dbPaid = await q(
      `SELECT COALESCE(SUM(total),0)::float AS s, COUNT(*)::int AS n FROM orders WHERE "vendorId"=$1::text AND "paymentStatus"='paid'`,
      [vid],
    );
    const dbPaidBk = await q(
      `SELECT COALESCE(SUM("totalPrice"),0)::float AS s, COUNT(*)::int AS n FROM bookings WHERE "vendorId"=$1::text AND "paymentStatus"='paid'`,
      [vid],
    );
    const dbPending = await q(
      `SELECT COALESCE(SUM(amount),0)::float AS s, COUNT(*)::int AS n FROM payment_receipts WHERE "vendorId"=$1::text AND status='pending'`,
      [vid],
    );
    // R1-D203/D301: العمولة على طلبات الأونلاين بس هنا (حجز الخدمة
    // مش تأجير سيارات فعمولته صفر) — الأساس طلبات مدفوعة غير ملغية.
    const dbCommBase = await q(
      `SELECT COALESCE(SUM(total),0) AS s FROM orders
        WHERE "vendorId"=$1::text AND status<>'cancelled' AND "paymentStatus"='paid'`,
      [vid],
    );
    const dbSubPay = await q(
      `SELECT COALESCE(SUM(amount) FILTER (WHERE kind='subscription'),0)::float AS sub,
              COALESCE(SUM(amount) FILTER (WHERE kind='commission'),0)::float AS comm
       FROM subscription_payments WHERE "vendorId"=$1::text`,
      [vid],
    );
    const dbRefundPend = await q(
      `SELECT COALESCE(SUM(rem),0)::float AS s FROM (
         SELECT (SELECT COALESCE(SUM(amount),0) FROM wallet_ledger w WHERE w."refundRequestId"::text=r.id::text) AS rem
         FROM refund_requests r WHERE r."vendorId"=$1::text AND r.status IN ('approved','cash_pending_admin','disputed')) t
       WHERE rem>0`,
      [vid],
    );
    const dbRefundSettled = await q(
      `SELECT COALESCE(SUM(amount),0)::float AS s FROM refund_requests WHERE "vendorId"=$1::text AND status='settled_customer'`,
      [vid],
    );
    const dbRevOrders = await q(
      `SELECT COALESCE(SUM(total),0)::float AS s, COUNT(*)::int AS n FROM orders WHERE "vendorId"=$1::text AND status<>'cancelled'`,
      [vid],
    );
    const dbRevBk = await q(
      `SELECT COALESCE(SUM("totalPrice"),0)::float AS s, COUNT(*)::int AS n FROM bookings WHERE "vendorId"=$1::text AND status<>'cancelled'`,
      [vid],
    );

    const dbPaidSales = r2(dbPaid.s + dbPaidBk.s);
    const dbPaidCount = dbPaid.n + dbPaidBk.n;
    const dbAccrued = r2((dbCommBase.s * 10) / 100);
    const dbRevenueAll = r2(dbRevOrders.s + dbRevBk.s);

    // المتوقع الصريح = صفوف القاعدة أولًا (السيناريو نفسه صح)
    expect({ label, paidSales: dbPaidSales }).toEqual({
      label,
      paidSales: exp.paidSales,
    });
    expect(dbPaidCount).toBe(exp.paidCount);
    expect(r2(dbPending.s)).toBe(exp.pending);
    expect(dbPending.n).toBe(exp.pendingCount);
    expect(dbAccrued).toBe(exp.commissionAccrued);
    expect(r2(dbSubPay.comm)).toBe(exp.commissionPaid);
    expect(r2(dbRefundPend.s)).toBe(exp.refundPending);
    expect(r2(dbRefundSettled.s)).toBe(exp.refundSettledCustomer);
    expect(dbRevenueAll).toBe(exp.revenueAll);
    expect(dbRevOrders.n).toBe(exp.ordersAll);
    expect(dbRevBk.n).toBe(exp.bookingsAll);

    // --- تقرير التاجر + الموظف: مدفوعات النشاط ---
    for (const [who, tok] of [
      ['vendor', owner.token],
      ['employee', emp.token],
    ] as const) {
      const pays = await req('GET', `/payments/vendor?vendorId=${vid}`, tok);
      expect(pays.status).toBe(200);
      const sum = r2(
        (pays.body as any[]).reduce((a, p) => a + Number(p.amount), 0),
      );
      expect({ label, who, sum }).toEqual({ label, who, sum: dbPaidSales });
      expect((pays.body as any[]).length).toBe(dbPaidCount);
      // المعلّق
      const pend = await req('GET', '/payments/pending-receipts', tok);
      const mine = (pend.body as any[]).filter((r) => r.vendorId === vid);
      expect(r2(mine.reduce((a, r) => a + Number(r.amount), 0))).toBe(
        r2(dbPending.s),
      );
      expect(mine.length).toBe(dbPending.n);
      // تسوية الاستردادات
      const stl = await req('GET', `/refunds/settlement/${vid}`, tok);
      expect(stl.status).toBe(200);
      expect(r2(stl.body.pendingRefundDeductions.total)).toBe(
        r2(dbRefundPend.s),
      );
      expect(r2(stl.body.totals.settledCustomerTotal)).toBe(
        r2(dbRefundSettled.s),
      );
      // دفتر الاشتراك/العمولة (نفس الأرقام للتاجر والموظف صاحب payments.view)
      const sub = await req('GET', `/subscriptions/vendor/${vid}`, tok);
      expect({ label, who, st: sub.status }).toEqual({ label, who, st: 200 });
      expect(r2(sub.body.commissionAccrued)).toBe(dbAccrued);
      expect(r2(sub.body.commissionPaid)).toBe(r2(dbSubPay.comm));
      expect(r2(sub.body.commissionOwed)).toBe(
        r2(Math.max(0, dbAccrued - dbSubPay.comm)),
      );
      expect(r2(sub.body.pendingRefundDeductions)).toBe(r2(dbRefundPend.s));
      expect(r2(sub.body.totalPaidLifetime)).toBe(r2(dbSubPay.sub));
    }
    // تفصيل العمولة (تاجر + موظف)
    for (const tok of [owner.token, emp.token]) {
      const cd = await req(
        'GET',
        `/subscriptions/vendor/${vid}/commission`,
        tok,
      );
      expect(cd.status).toBe(200);
      expect(r2(cd.body.accrued)).toBe(dbAccrued);
      expect(r2(cd.body.paid)).toBe(r2(dbSubPay.comm));
      expect(r2(cd.body.owed)).toBe(r2(Math.max(0, dbAccrued - dbSubPay.comm)));
    }
    // --- تقرير المالك ---
    const rev = await req(
      'GET',
      `/admin/reports/revenue?vendorId=${vid}`,
      admin,
    );
    expect(rev.status).toBe(200);
    const row = (rev.body.byVendor as any[]).find((r) => r.vendorId === vid);
    expect(row).toBeTruthy();
    expect(r2(row.revenue)).toBe(dbRevenueAll);
    expect(row.orders).toBe(dbRevOrders.n);
    expect(row.bookings).toBe(dbRevBk.n);
    expect(r2(row.commissions)).toBe(dbAccrued);
    expect(r2(row.refundsOwed)).toBe(r2(dbRefundPend.s));
    expect(r2(row.netDue)).toBe(r2(dbRevenueAll - dbRefundPend.s));
    expect(r2(rev.body.all.revenue)).toBe(dbPaidSales);
    // مشتركو المالك: نفس دفتر العمولة/الاسترداد
    const subs = await req('GET', '/subscriptions/admin/subscribers', admin);
    expect(subs.status).toBe(200);
    const srow = (
      (subs.body.subscribers ?? subs.body.rows ?? subs.body) as any[]
    ).find((r) => r.vendorId === vid);
    expect(srow).toBeTruthy();
    expect(r2(srow.commissionAccrued)).toBe(dbAccrued);
    expect(r2(srow.commissionOwed)).toBe(
      r2(Math.max(0, dbAccrued - dbSubPay.comm)),
    );
    expect(r2(srow.pendingRefundDeductions)).toBe(r2(dbRefundPend.s));

    log.push(
      `${label}: paid=${dbPaidSales}(${dbPaidCount}) pending=${r2(dbPending.s)}(${dbPending.n}) ` +
        `commAcc=${dbAccrued} commPaid=${r2(dbSubPay.comm)} refundPend=${r2(dbRefundPend.s)} ` +
        `refundSettled=${r2(dbRefundSettled.s)} revenueAll=${dbRevenueAll} orders=${dbRevOrders.n} bookings=${dbRevBk.n} subPaid=${r2(dbSubPay.sub)}`,
    );
  }

  beforeAll(async () => {
    expect(process.env.IDEA1FIN_DB_URL).toBeTruthy();
    db = new Client({ connectionString: process.env.IDEA1FIN_DB_URL });
    await db.connect();
    const r = await req('POST', '/auth/login', undefined, {
      phone: '01000000000',
      password: process.env.OWNER_PASSWORD,
    });
    expect([200, 201]).toContain(r.status);
    admin = r.body.token;
    const catsRes = await req('GET', '/categories', admin);
    for (const c of catsRes.body as any[]) cats[c.slug] = c.id;
    owner = await freshCustomer('صاحب صيدلية تحقق مالي فكرة واحد');
    const join = await req('POST', '/vendors', owner.token, {
      nameAr: 'صيدلية تحقق مالي فكرة واحد',
      categoryId: cats['pharmacies'],
      phone: owner.phone,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
      paymentDetails: {
        wallets: { vodafone: '01044444444' },
        walletNames: { vodafone: 'صيدلية تحقق مالي' },
        instapay: 'fin@instapay',
        instapayName: 'صيدلية تحقق مالي',
      },
    });
    expect([200, 201]).toContain(join.status);
    vendor = join.body;
    const ap = await req('POST', `/vendors/${vendor.id}/approve`, admin, {
      categoryId: cats['pharmacies'],
      revenueModel: 'both',
      amountMonthly: 300,
      commissionPercent: 10,
    });
    expect([200, 201]).toContain(ap.status);
    // اشتراك أول شهر: إيصال التاجر + «تم الاستلام» المالك = دفتر 300
    const subRc = await req(
      'POST',
      `/subscriptions/vendor/${vendor.id}/submit-receipt`,
      owner.token,
      {
        method: 'instapay',
        receiptNumber: `FIN-SUB-${vendor.id.slice(0, 8)}`,
        amount: 300,
      },
    );
    expect([200, 201]).toContain(subRc.status);
    const subCf = await req(
      'POST',
      `/subscriptions/receipts/${subRc.body.id}/confirm`,
      admin,
      { reason: 'تحقق' },
    );
    expect([200, 201]).toContain(subCf.status);
    const p = await req('POST', `/vendors/${vendor.id}/products`, owner.token, {
      description: 'وصف منتج اختبار',
      nameAr: 'منتج تحقق مالي',
      categoryId: cats['pharmacies'],
      price: 100,
      stock: 50,
      kind: 'product',
    });
    expect([200, 201]).toContain(p.status);
    product = p.body;
    customer = await freshCustomer('زبون تحقق مالي فكرة واحد');
    emp = await freshCustomer('موظف تحقق مالي فكرة واحد');
    empR = await freshCustomer('موظف إيصالات تحقق مالي');
    await inviteAccept(emp, [
      'orders.view',
      'orders.update_status',
      'orders.confirm_payment',
      'bookings.view',
      'bookings.confirm_payment',
      'bookings.cancel',
      'bookings.reschedule',
      'payments.view',
      'refunds.view',
      'refunds.cash_proof',
    ]);
    await inviteAccept(empR, [
      'orders.confirm_payment',
      'bookings.confirm_payment',
    ]);
  });
  afterAll(async () => {
    console.log('\n[financial-checkpoints]\n' + log.join('\n'));
    await db.end();
  });

  const ZERO = {
    paidSales: 0,
    paidCount: 0,
    pending: 0,
    pendingCount: 0,
    commissionAccrued: 0,
    commissionPaid: 0,
    refundPending: 0,
    refundSettledCustomer: 0,
    revenueAll: 0,
    ordersAll: 0,
    bookingsAll: 0,
  };

  it('(0) خط الأساس + قفل userId + موظف الإيصالات بلا ملخص مالي', async () => {
    await checkpoint('baseline', ZERO);
    // مسار userId مقفول في المسارين (الدعوات + الفريق القديم)
    const stranger = await freshCustomer('غريب تحقق مالي فكرة واحد');
    const byId1 = await req(
      'POST',
      `/vendors/${vendor.id}/team-invitations`,
      owner.token,
      { userId: stranger.id, role: 'staff', permissions: [] },
    );
    expect(byId1.status).toBe(400);
    const byId2 = await req('POST', `/vendors/${vendor.id}/team`, owner.token, {
      userId: stranger.id,
      role: 'staff',
      permissions: [],
    });
    expect(byId2.status).toBe(400);
    const invCount = await q(
      `SELECT COUNT(*)::int AS n FROM vendor_team_invitations WHERE "vendorId"=$1::text AND "inviteeUserId"=$2::text`,
      [vendor.id, stranger.id],
    );
    expect(invCount.n).toBe(0);
    // موظف إيصالات بس: المعلّق يتشاف، الملخص المالي لا (API)
    expect(
      (await req('GET', `/payments/vendor?vendorId=${vendor.id}`, empR.token))
        .status,
    ).toBe(403);
    expect(
      (await req('GET', `/subscriptions/vendor/${vendor.id}`, empR.token))
        .status,
    ).toBe(403);
    expect(
      (await req('GET', `/refunds/settlement/${vendor.id}`, empR.token)).status,
    ).toBe(403);
    expect(
      (await req('GET', '/payments/pending-receipts', empR.token)).status,
    ).toBe(200);
  });

  async function orderWithReceipt() {
    const o = await req('POST', '/orders', customer.token, {
      vendorId: vendor.id,
      items: [{ productId: product.id, quantity: 1 }],
      deliveryType: 'pickup',
      paymentMethod: 'instapay',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(o.status);
    expect(Number(o.body.total)).toBe(100);
    const rc = await req(
      'POST',
      `/orders/${o.body.id}/receipt`,
      customer.token,
      {
        method: 'instapay',
        receiptNumber: `FIN-${o.body.id.slice(0, 8)}-${seq++}`,
        amount: 100,
      },
    );
    expect([200, 201]).toContain(rc.status);
    return o.body;
  }
  async function bookingWithReceipt(days: number, timeSlot: string) {
    const bk = await req('POST', '/bookings/service', customer.token, {
      vendorId: vendor.id,
      productId: product.id,
      date: datePlus(days),
      timeSlot,
      paymentMethod: 'instapay',
    });
    expect([200, 201]).toContain(bk.status);
    expect(Number(bk.body.totalPrice)).toBe(100);
    const rc = await req(
      'POST',
      `/bookings/${bk.body.id}/receipt`,
      customer.token,
      {
        method: 'instapay',
        receiptNumber: `FIN-BK-${bk.body.id.slice(0, 8)}`,
        amount: 100,
      },
    );
    expect([200, 201]).toContain(rc.status);
    return bk.body;
  }

  it('(1) الموظف يؤكد إيصال طلب + يحدّث حالته — المبيعات والعمولة تتحرك برقمها', async () => {
    const o = await orderWithReceipt();
    await checkpoint('order1-receipt-pending', {
      ...ZERO,
      pending: 100,
      pendingCount: 1,
      revenueAll: 100,
      ordersAll: 1,
    });
    const cf = await req(
      'POST',
      `/orders/${o.id}/confirm-receipt`,
      emp.token,
      {},
    );
    expect([200, 201]).toContain(cf.status);
    await checkpoint('order1-confirmed-by-emp', {
      ...ZERO,
      paidSales: 100,
      paidCount: 1,
      commissionAccrued: 10,
      revenueAll: 100,
      ordersAll: 1,
    });
    const st = await req('PATCH', `/orders/${o.id}/status`, emp.token, {
      status: 'preparing',
    });
    expect([200, 201]).toContain(st.status);
    await checkpoint('order1-preparing-by-emp', {
      ...ZERO,
      paidSales: 100,
      paidCount: 1,
      commissionAccrued: 10,
      revenueAll: 100,
      ordersAll: 1,
    });
    const audit = await q(
      `SELECT COUNT(*)::int AS n FROM audit_log WHERE "actorId"=$1::text AND action LIKE '%receipt%confirm%'`,
      [emp.id],
    );
    expect(audit.n).toBeGreaterThanOrEqual(1);
  });

  it('(2) الموظف يرفض إيصال طلب — لا مبيعة ولا عمولة من المرفوض', async () => {
    const o = await orderWithReceipt();
    await checkpoint('order2-pending', {
      ...ZERO,
      paidSales: 100,
      paidCount: 1,
      pending: 100,
      pendingCount: 1,
      commissionAccrued: 10,
      revenueAll: 200,
      ordersAll: 2,
    });
    const rj = await req('POST', `/orders/${o.id}/reject-receipt`, emp.token, {
      reason: 'المبلغ مش واصل',
    });
    expect([200, 201]).toContain(rj.status);
    await checkpoint('order2-rejected-by-emp', {
      ...ZERO,
      paidSales: 100,
      paidCount: 1,
      commissionAccrued: 10,
      revenueAll: 200,
      ordersAll: 2,
    });
    const rcRow = await q(
      `SELECT status FROM payment_receipts WHERE "orderId"=$1::text ORDER BY "createdAt" DESC LIMIT 1`,
      [o.id],
    );
    expect(rcRow.status).toBe('rejected');
  });

  it('(3) الموظف يؤكد إيصال حجز + يعيد جدولته — المبيعات تزيد والعمولة ثابتة (حجز خدمة بلا عمولة R1-D203)', async () => {
    const bk = await bookingWithReceipt(30, '15:00');
    await checkpoint('booking1-pending', {
      ...ZERO,
      paidSales: 100,
      paidCount: 1,
      pending: 100,
      pendingCount: 1,
      commissionAccrued: 10,
      revenueAll: 300,
      ordersAll: 2,
      bookingsAll: 1,
    });
    const cf = await req(
      'POST',
      `/bookings/${bk.id}/confirm-receipt`,
      emp.token,
      {},
    );
    expect([200, 201]).toContain(cf.status);
    await checkpoint('booking1-confirmed-by-emp', {
      ...ZERO,
      paidSales: 200,
      paidCount: 2,
      commissionAccrued: 10,
      revenueAll: 300,
      ordersAll: 2,
      bookingsAll: 1,
    });
    const rs = await req('POST', `/bookings/${bk.id}/reschedule`, emp.token, {
      date: datePlus(31),
      timeSlot: '16:00',
    });
    expect([200, 201]).toContain(rs.status);
    await checkpoint('booking1-rescheduled-by-emp', {
      ...ZERO,
      paidSales: 200,
      paidCount: 2,
      commissionAccrued: 10,
      revenueAll: 300,
      ordersAll: 2,
      bookingsAll: 1,
    });
  });

  it('(4) الموظف يلغي حجزًا مدفوعًا — استرداد معتمد معلّق برقمه في كل التقارير', async () => {
    const bk = await bookingWithReceipt(32, '15:00');
    const cf = await req(
      'POST',
      `/bookings/${bk.id}/confirm-receipt`,
      emp.token,
      {},
    );
    expect([200, 201]).toContain(cf.status);
    await checkpoint('booking2-confirmed', {
      ...ZERO,
      paidSales: 300,
      paidCount: 3,
      commissionAccrued: 10,
      revenueAll: 400,
      ordersAll: 2,
      bookingsAll: 2,
    });
    const cx = await req('POST', `/bookings/${bk.id}/cancel`, emp.token, {
      reason: 'المركز قفل اليوم ده',
    });
    expect([200, 201]).toContain(cx.status);
    expect(Number(cx.body.refund.amount)).toBe(100);
    expect(cx.body.refund.status).toBe('approved');
    // الإلغاء بيقلب الحجز refunded: بيخرج من المبيعات المدفوعة
    // (200) ومن إيراد المالك غير الملغي (300: طلبان + حجز حي)،
    // والاسترداد المعلّق 100 سطر مستقل في كل التقارير.
    await checkpoint('booking2-cancelled-by-emp', {
      ...ZERO,
      paidSales: 200,
      paidCount: 2,
      commissionAccrued: 10,
      refundPending: 100,
      revenueAll: 300,
      ordersAll: 2,
      bookingsAll: 1,
    });
    (globalThis as any).__refundId = cx.body.refund.refundRequestId;
  });

  it('(5) الموظف يسوّي الاسترداد بصلاحيته (حجز كاش + إثبات تحويل) والعميل يؤكد الاستلام', async () => {
    const refundId = (globalThis as any).__refundId as string;
    expect(refundId).toBeTruthy();
    const hold = await req(
      'POST',
      `/refunds/${refundId}/cash-hold`,
      emp.token,
      {},
    );
    expect([200, 201]).toContain(hold.status);
    const rel = await req(
      'POST',
      `/refunds/${refundId}/cash-hold/release`,
      emp.token,
      {},
    );
    expect([200, 201]).toContain(rel.status);
    const proof = await req(
      'POST',
      `/refunds/${refundId}/payout-proof`,
      emp.token,
      { receiptNumber: 'FIN-PAYOUT-1', payoutMethod: 'instapay' },
    );
    expect([200, 201]).toContain(proof.status);
    await checkpoint('refund-payout-proof-by-emp', {
      ...ZERO,
      paidSales: 200,
      paidCount: 2,
      commissionAccrued: 10,
      refundPending: 100,
      revenueAll: 300,
      ordersAll: 2,
      bookingsAll: 1,
    });
    const got = await req(
      'POST',
      `/refunds/${refundId}/confirm-received`,
      customer.token,
      {},
    );
    expect([200, 201]).toContain(got.status);
    await checkpoint('refund-settled-customer', {
      ...ZERO,
      paidSales: 200,
      paidCount: 2,
      commissionAccrued: 10,
      refundSettledCustomer: 100,
      revenueAll: 300,
      ordersAll: 2,
      bookingsAll: 1,
    });
    const wallet = await q(
      `SELECT COALESCE(SUM(amount),0)::float AS s FROM wallet_ledger WHERE "vendorId"=$1::text AND "userId"=$2::text`,
      [vendor.id, customer.id],
    );
    expect(r2(wallet.s)).toBe(0);
  });

  it('(6) كشف عمولة الشهر + دفعها — الدفتر والكشف والتقارير على رقم واحد', async () => {
    const period = new Date().toISOString().slice(0, 7);
    const run = await req(
      'POST',
      '/subscriptions/admin/run-commission-settlement',
      admin,
      { period },
    );
    expect([200, 201]).toContain(run.status);
    const mine = (run.body.statements as any[]).filter(
      (s) => s.vendorId === vendor.id,
    );
    expect(mine.length).toBe(1);
    expect(r2(mine[0].amount)).toBe(10);
    for (const tok of [owner.token, emp.token]) {
      const list = await req(
        'GET',
        `/subscriptions/vendor/${vendor.id}/commission-statements`,
        tok,
      );
      expect(list.status).toBe(200);
      const st = (list.body as any[]).find((s) => s.period === period);
      expect(st).toBeTruthy();
      expect(r2(st.amount)).toBe(10);
      expect(r2(st.paidAmount)).toBe(0);
      expect(st.status).toBe('pending');
    }
    const dbSt = await q(
      `SELECT amount::float AS a, "paidAmount"::float AS p, status FROM commission_statements WHERE "vendorId"=$1::text AND period=$2::text`,
      [vendor.id, period],
    );
    expect(r2(dbSt.a)).toBe(10);
    expect(r2(dbSt.p)).toBe(0);
    expect(dbSt.status).toBe('pending');
    // التاجر يدفع العمولة بإيصال والمالك يؤكد الاستلام
    const rc = await req(
      'POST',
      `/subscriptions/vendor/${vendor.id}/submit-commission-receipt`,
      owner.token,
      {
        method: 'instapay',
        receiptNumber: `FIN-COMM-${vendor.id.slice(0, 8)}`,
        amount: 10,
      },
    );
    expect([200, 201]).toContain(rc.status);
    const cf = await req(
      'POST',
      `/subscriptions/receipts/${rc.body.id}/confirm`,
      admin,
      { reason: 'تحقق' },
    );
    expect([200, 201]).toContain(cf.status);
    await checkpoint('commission-paid', {
      ...ZERO,
      paidSales: 200,
      paidCount: 2,
      commissionAccrued: 10,
      commissionPaid: 10,
      refundSettledCustomer: 100,
      revenueAll: 300,
      ordersAll: 2,
      bookingsAll: 1,
    });
    const dbSt2 = await q(
      `SELECT "paidAmount"::float AS p, status FROM commission_statements WHERE "vendorId"=$1::text AND period=$2::text`,
      [vendor.id, period],
    );
    expect(r2(dbSt2.p)).toBe(10);
    expect(dbSt2.status).toBe('paid');
  });
});
