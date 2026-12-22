type ApiRow = {
  [key: string]: unknown;
  action: string;
  alreadySettled: boolean;
  amount: number;
  approveBody: ApiRow;
  body: string;
  booking: ApiRow;
  code: string;
  company: ApiRow;
  courier: ApiRow;
  customer: ApiRow;
  details: ApiRow;
  doctor: ApiRow;
  employee: ApiRow;
  entries: ApiRow[];
  etisalat: string;
  extras: ApiRow[];
  groupOrderIds: string[];
  id: string;
  kind: string;
  length: number;
  message: string;
  name: string;
  onlinePayableTotal: number;
  orange: string;
  order: ApiRow;
  owed: number;
  owner: ApiRow;
  ownerToken: string;
  patient: ApiRow;
  paymentStatus: string;
  phone: string;
  product: ApiRow;
  receiptMonth: string;
  resourceId: string;
  revenueModel: string;
  settledVia: string;
  slug: string;
  status: string;
  storageFailedPaths: string[];
  subscribers: ApiRow[];
  subscriptionId: string;
  subscriptionPaidUntil: string;
  teamMemberships: ApiRow[];
  token: string;
  total: number;
  user: ApiRow;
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
// Revenue-followup-2 W1 — STUCK COMMISSION RECEIPT.
// Live defect (build dc25f5c, re-check f59d6108): vendor B submitted a
// 1 EGP cash commission receipt; the owner then settled B's commission
// via the MANUAL «تعليم عمولة مدفوعة نقدًا» control (audit
// commission.cash_paid, ledger row, owed → 0). The receipt row itself
// was never confirmed through the queue, so it stayed pending — and
// clicking «تأكيد الاستلام» failed with «Receipt amount 1 exceeds the
// commission owed (0)». The manual-settle path and the queue-confirm
// path settle the SAME obligation with no reconciliation.
// Fix: the queue confirm accepts an ALREADY-SETTLED receipt — the
// receipt is confirmed WITHOUT a second ledger row (no double-count),
// audited under its own distinct action
// ('commission.receipt_already_settled' /
// 'subscription.receipt_already_settled': no money moves at this
// confirm, so '*.receipt_confirmed' must NOT be written for it, and a
// genuinely-paid receipt must NOT be '*.receipt_rejected' — W2 audit
// guidance). Same shape for subscription receipts (manual
// record-payment + pending receipt). NOTE (W2): POST
// /subscriptions/receipts/:id/reject already clears a pending receipt
// from the queue at API level — but rejecting a genuinely-paid receipt
// mislabels history and misinforms the vendor, so it is the wrong
// clearing action here; confirm-as-already-settled is the correct one.
// E2E over HTTP, same harness as revenue-followup-1.e2e-spec.ts.
const BASE = process.env.API_BASE || 'http://localhost:3000';

async function get(path: string) {
  const res = await fetch(BASE + path);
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
  return body.token;
}

let phoneSeq = 0;
async function freshUser(): Promise<ApiRow> {
  const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'RF اثنان W واحد test user عام',
  });
  expect(status).toBe(201);
  expect(body.code).toBeTruthy();
  expect(body.id).toBeTruthy();
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  expect([200, 201]).toContain(v.status);
  expect(v.body.token).toBeTruthy();
  return { id: body.id, phone, token: v.body.token } as ApiRow;
}

async function login(phone: string): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password: 'TestPass2026!',
  });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token;
}

let nameSeq = 0;
const uniqName = (base: string) => `${base} RF2W1 ${Date.now()}-${nameSeq++}`;
const curMonth = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
};

describe('Revenue-followup-2 W1 — stuck receipt: manual settle + pending receipt', () => {
  let admin: string;
  let restCat: ApiRow;
  let customer: { token: string };

  beforeAll(async () => {
    admin = await ownerToken();
    const cats = await get('/categories');
    expect(cats.status).toBe(200);
    restCat = mustRow(
      asRows(asRows(cats.body)).find((c) => c.slug === 'restaurants'),
    );
    expect(restCat).toBeTruthy();
    customer = await freshUser();
  });

  async function makePendingVendor(
    owner: ApiRow,
    categoryId: string,
    nameAr: string,
  ) {
    const { status, body } = await req('POST', '/vendors', owner.token, {
      nameAr,
      categoryId,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(status);
    expect(body.status).toBe('pending');
    return body;
  }

  async function approveVendor(
    vendorId: string,
    ownerId: string,
    body: Partial<ApiRow>,
  ) {
    return req('POST', `/vendors/${vendorId}/approve`, admin, {
      ownerId,
      ...body,
    });
  }

  async function makeProduct(
    ownerToken: string,
    vendorId: string,
    price: number,
  ) {
    const { status, body } = await req(
      'POST',
      `/vendors/${vendorId}/products`,
      ownerToken,
      {
        description: 'وصف منتج اختبار',
        nameAr: uniqName('منتج اختبار'),
        categoryId: restCat.id,
        price,
        stock: 100000,
      },
    );
    expect([200, 201]).toContain(status);
    expect(body.id).toBeTruthy();
    return body;
  }

  async function registerInstapay(ownerToken: string, vendorId: string) {
    const { status } = await req(
      'PATCH',
      `/vendors/${vendorId}/payment-details`,
      ownerToken,
      {
        paymentDetails: {
          instapay: 'rf2w1@instapay',
          instapayName: 'محمد أحمد علي حسن',
          wallets: { vodafone: '01001234567' },
          walletNames: { vodafone: 'محمد أحمد علي حسن' },
        },
      },
    );
    expect(status).toBe(200);
  }

  async function makeOrder(vendorId: string, productId: string) {
    const { status, body } = await req('POST', '/orders', customer.token, {
      vendorId,
      items: [{ productId, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'instapay',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(status);
    expect(body.id).toBeTruthy();
    expect(body.status).not.toBe('cancelled');
    return body;
  }

  // audit-decisions-6 (قرار 5): العمولة على المحصّل بس — الطلب
  // لازم يتدفع الأول (إيصال + تأكيد التاجر) قبل ما تُحتسب عمولته.
  async function payOrder(order: ApiRow, vendorOwnerToken: string) {
    const sub = await req(
      'POST',
      `/orders/${order.id}/receipt`,
      customer.token,
      {
        method: 'instapay',
        receiptNumber: `AD6-${Date.now()}-${Math.floor(Math.random() * 1e9)}`,
        amount: Number(order.onlinePayableTotal ?? order.total),
      },
    );
    expect([200, 201]).toContain(sub.status);
    const conf = await req(
      'POST',
      `/orders/${order.id}/confirm-receipt`,
      vendorOwnerToken,
    );
    expect([200, 201]).toContain(conf.status);
    expect(conf.body.paymentStatus).toBe('paid');
  }

  async function commissionOwed(vendorId: string) {
    const d = await req(
      'GET',
      `/subscriptions/vendor/${vendorId}/commission`,
      admin,
    );
    expect(d.status).toBe(200);
    return Number(d.body.owed);
  }

  async function ledgerRowsFor(vendorId: string) {
    const led = await req('GET', '/subscriptions/admin/payments', admin);
    expect(led.status).toBe(200);
    expect(Array.isArray(led.body)).toBe(true);
    return asRows(asRows(led.body)).filter((r) => r.vendorId === vendorId);
  }

  async function queueRowFor(receiptId: string) {
    const queue = await req('GET', '/subscriptions/receipts/pending', admin);
    expect(queue.status).toBe(200);
    return asRows(asRows(queue.body)).find((r) => r.id === receiptId);
  }

  async function auditRowsFor(action: string, match: (r: ApiRow) => boolean) {
    const log = await req('GET', '/admin/audit-log', admin);
    expect(log.status).toBe(200);
    expect(Array.isArray(log.body)).toBe(true);
    return asRows(asRows(log.body)).filter(
      (r) => r.action === action && match(r),
    );
  }

  async function subscriptionIdFor(vendorId: string) {
    const subs = await req('GET', '/subscriptions/admin/subscribers', admin);
    expect(subs.status).toBe(200);
    const row = mustRow(
      subs.body.subscribers.find((r) => r.vendorId === vendorId),
    );
    expect(row).toBeTruthy();
    expect(row.subscriptionId).toBeTruthy();
    return row.subscriptionId;
  }

  async function makeCommissionVendor(price: number): Promise<ApiRow> {
    const owner = await freshUser();
    const pending = await makePendingVendor(
      owner,
      restCat.id,
      uniqName('مطعم عمولة فقط'),
    );
    const { status, body } = await approveVendor(pending.id, owner.id, {
      revenueModel: 'commission',
      commissionPercent: 10,
      categoryId: restCat.id,
    });
    expect([200, 201]).toContain(status);
    expect(body.vendor.revenueModel).toBe('commission');
    const ownerTok = await login(owner.phone);
    await req(
      'POST',
      `/subscriptions/vendor/${pending.id}/agree-terms`,
      ownerTok,
      {},
    );
    await registerInstapay(ownerTok, pending.id);
    const product = await makeProduct(ownerTok, pending.id, price);
    const order = await makeOrder(pending.id, product.id);
    // audit-decisions-6: العمولة على المحصّل بس — ادفع الطلب الأول.
    await payOrder(order, ownerTok);
    const owed = await commissionOwed(pending.id);
    expect(owed).toBeGreaterThan(0);
    return { id: pending.id, owner, ownerToken: ownerTok, owed } as ApiRow;
  }

  async function makeSubscriptionVendor(): Promise<ApiRow> {
    const owner = await freshUser();
    const pending = await makePendingVendor(
      owner,
      restCat.id,
      uniqName('مطعم اشتراك فقط'),
    );
    const { status, body } = await approveVendor(pending.id, owner.id, {
      amountMonthly: 500,
      commissionPercent: 10,
      categoryId: restCat.id,
    });
    expect([200, 201]).toContain(status);
    expect(body.vendor.revenueModel).toBe('subscription');
    const ownerTok = await login(owner.phone);
    return { id: pending.id, owner, ownerToken: ownerTok } as ApiRow;
  }

  it('(i) LIVE FLOW: 1 EGP receipt + manual settle first → queue confirm clears it, no double ledger row', async () => {
    // Exact live shape: vendor B owed 1 EGP (10 EGP order @ 10%).
    const v = await makeCommissionVendor(10);
    expect(v.owed).toBeCloseTo(1, 2);
    const submitted = await req(
      'POST',
      `/subscriptions/vendor/${v.id}/submit-commission-receipt`,
      v.ownerToken,
      {
        method: 'cash',
        amount: 1,
      },
    );
    expect([200, 201]).toContain(submitted.status);
    expect(submitted.body.status).toBe('pending');
    const receiptId = submitted.body.id;
    expect(await queueRowFor(receiptId)).toBeTruthy();
    // The owner settles via the MANUAL control (as happened live).
    const paid = await req(
      'POST',
      `/subscriptions/vendor/${v.id}/commission-cash-paid`,
      admin,
      {
        amount: 1,
        method: 'cash',
      },
    );
    expect([200, 201]).toContain(paid.status);
    expect(await commissionOwed(v.id)).toBe(0);
    expect(await ledgerRowsFor(v.id)).toHaveLength(1);
    // BEFORE THE FIX this confirm 409'd with «Receipt amount 1
    // exceeds the commission owed (0)» and the receipt stayed pending.
    const confirmed = await req(
      'POST',
      `/subscriptions/receipts/${receiptId}/confirm`,
      admin,
      { reason: 'تحقق' },
    );
    expect([200, 201]).toContain(confirmed.status);
    expect(confirmed.body.status).toBe('confirmed');
    expect(confirmed.body.alreadySettled).toBe(true);
    // The receipt leaves the pending queue…
    expect(await queueRowFor(receiptId)).toBeUndefined();
    // …owed stays 0, and the ledger still has EXACTLY the one manual
    // row — confirming an already-settled receipt writes NO second row.
    expect(await commissionOwed(v.id)).toBe(0);
    const rows = await ledgerRowsFor(v.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].kind).toBe('commission');
    expect(Number(rows[0].amount)).toBeCloseTo(1, 2);
    // Audit trail intact: the money (cash_paid) AND the receipt
    // resolution are both there — the resolution under its OWN action
    // ('commission.receipt_already_settled': no money moves at this
    // confirm, so '*.receipt_confirmed' must NOT be written for it).
    const cashPaid = await auditRowsFor(
      'commission.cash_paid',
      (r: ApiRow) => r.resourceId === v.id,
    );
    expect(cashPaid.length).toBeGreaterThanOrEqual(1);
    const receiptSettled = await auditRowsFor(
      'commission.receipt_already_settled',
      (r: ApiRow) => r.resourceId === receiptId,
    );
    expect(receiptSettled).toHaveLength(1);
    expect(receiptSettled[0].details?.amount).toBe(1);
    expect(receiptSettled[0].details?.settledVia).toBe('commission.cash_paid');
    const receiptConfirmed = await auditRowsFor(
      'commission.receipt_confirmed',
      (r: ApiRow) => r.resourceId === receiptId,
    );
    expect(receiptConfirmed).toHaveLength(0);
    // Re-confirm is still 409.
    const reconfirm = await req(
      'POST',
      `/subscriptions/receipts/${receiptId}/confirm`,
      admin,
      { reason: 'تحقق' },
    );
    expect(reconfirm.status).toBe(409);
  });

  it('(ii) fresh-receipt happy path still works (submit → queue → confirm → owed 0 → ledger row)', async () => {
    const v = await makeCommissionVendor(100);
    expect(v.owed).toBeCloseTo(10, 2);
    const submitted = await req(
      'POST',
      `/subscriptions/vendor/${v.id}/submit-commission-receipt`,
      v.ownerToken,
      {
        method: 'cash',
        amount: 10,
      },
    );
    expect([200, 201]).toContain(submitted.status);
    const receiptId = submitted.body.id;
    const row = mustRow(await queueRowFor(receiptId));
    expect(row).toBeTruthy();
    expect(row.kind).toBe('commission');
    expect(row.status).toBe('pending');
    const confirmed = await req(
      'POST',
      `/subscriptions/receipts/${receiptId}/confirm`,
      admin,
      { reason: 'تحقق' },
    );
    expect([200, 201]).toContain(confirmed.status);
    expect(confirmed.body.status).toBe('confirmed');
    expect(confirmed.body.alreadySettled).toBeUndefined();
    expect(await commissionOwed(v.id)).toBe(0);
    expect(await queueRowFor(receiptId)).toBeUndefined();
    const rows = await ledgerRowsFor(v.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].kind).toBe('commission');
    expect(Number(rows[0].amount)).toBeCloseTo(10, 2);
    const receiptConfirmed = await auditRowsFor(
      'commission.receipt_confirmed',
      (r: ApiRow) => r.resourceId === receiptId,
    );
    expect(receiptConfirmed).toHaveLength(1);
    expect(receiptConfirmed[0].details?.amount).toBe(10);
    // The normal (money-settling) confirm writes NO already-settled row.
    const receiptSettled = await auditRowsFor(
      'commission.receipt_already_settled',
      (r: ApiRow) => r.resourceId === receiptId,
    );
    expect(receiptSettled).toHaveLength(0);
  });

  it('(iii) duplicate-submit 409 and over-owed 400 still hold', async () => {
    const v = await makeCommissionVendor(100);
    expect(v.owed).toBeCloseTo(10, 2);
    const over = await req(
      'POST',
      `/subscriptions/vendor/${v.id}/submit-commission-receipt`,
      v.ownerToken,
      {
        method: 'cash',
        amount: 11,
      },
    );
    expect(over.status).toBe(400);
    const submitted = await req(
      'POST',
      `/subscriptions/vendor/${v.id}/submit-commission-receipt`,
      v.ownerToken,
      {
        method: 'cash',
        amount: 10,
      },
    );
    expect([200, 201]).toContain(submitted.status);
    const second = await req(
      'POST',
      `/subscriptions/vendor/${v.id}/submit-commission-receipt`,
      v.ownerToken,
      {
        method: 'cash',
        amount: 1,
      },
    );
    expect(second.status).toBe(409);
    // Clean up: confirm the pending receipt so it does not leak.
    const confirmed = await req(
      'POST',
      `/subscriptions/receipts/${submitted.body.id}/confirm`,
      admin,
      { reason: 'تحقق' },
    );
    expect([200, 201]).toContain(confirmed.status);
  });

  it('partial manual coverage still refuses, then clears once fully covered', async () => {
    const v = await makeCommissionVendor(100);
    expect(v.owed).toBeCloseTo(10, 2);
    const submitted = await req(
      'POST',
      `/subscriptions/vendor/${v.id}/submit-commission-receipt`,
      v.ownerToken,
      {
        method: 'cash',
        amount: 10,
      },
    );
    expect([200, 201]).toContain(submitted.status);
    const receiptId = submitted.body.id;
    // Owner records only 4 of the 10 — the receipt genuinely is not
    // fully covered yet, so confirm must still refuse.
    const paid4 = await req(
      'POST',
      `/subscriptions/vendor/${v.id}/commission-cash-paid`,
      admin,
      {
        amount: 4,
        method: 'cash',
      },
    );
    expect([200, 201]).toContain(paid4.status);
    expect(await commissionOwed(v.id)).toBeCloseTo(6, 2);
    const refused = await req(
      'POST',
      `/subscriptions/receipts/${receiptId}/confirm`,
      admin,
      { reason: 'تحقق' },
    );
    expect(refused.status).toBe(409);
    expect(String(refused.body.message ?? '')).toMatch(
      /أكبر من العمولة المستحقة/,
    );
    expect(await queueRowFor(receiptId)).toBeTruthy();
    // Owner records the remaining 6 — now the receipt is fully covered.
    const paid6 = await req(
      'POST',
      `/subscriptions/vendor/${v.id}/commission-cash-paid`,
      admin,
      {
        amount: 6,
        method: 'cash',
      },
    );
    expect([200, 201]).toContain(paid6.status);
    expect(await commissionOwed(v.id)).toBe(0);
    const confirmed = await req(
      'POST',
      `/subscriptions/receipts/${receiptId}/confirm`,
      admin,
      { reason: 'تحقق' },
    );
    expect([200, 201]).toContain(confirmed.status);
    expect(confirmed.body.alreadySettled).toBe(true);
    expect(await queueRowFor(receiptId)).toBeUndefined();
    // Ledger: exactly the two manual rows (4 + 6) — no third row.
    const rows = await ledgerRowsFor(v.id);
    expect(rows).toHaveLength(2);
    expect(rows.reduce((a, r) => a + Number(r.amount), 0)).toBeCloseTo(10, 2);
  });

  it('reverse ordering (commission): queue confirm first, then manual control refuses — no double-settle', async () => {
    const v = await makeCommissionVendor(100);
    expect(v.owed).toBeCloseTo(10, 2);
    const submitted = await req(
      'POST',
      `/subscriptions/vendor/${v.id}/submit-commission-receipt`,
      v.ownerToken,
      {
        method: 'cash',
        amount: 10,
      },
    );
    expect([200, 201]).toContain(submitted.status);
    const confirmed = await req(
      'POST',
      `/subscriptions/receipts/${submitted.body.id}/confirm`,
      admin,
      { reason: 'تحقق' },
    );
    expect([200, 201]).toContain(confirmed.status);
    expect(confirmed.body.alreadySettled).toBeUndefined();
    expect(await commissionOwed(v.id)).toBe(0);
    // The manual control must refuse when nothing is owed anymore.
    const manual = await req(
      'POST',
      `/subscriptions/vendor/${v.id}/commission-cash-paid`,
      admin,
      {
        amount: 1,
        method: 'cash',
      },
    );
    expect(manual.status).toBe(400);
    expect(String(manual.body.message ?? '')).toMatch(
      /أكبر من العمولة المستحقة \(0\)/,
    );
    expect(await ledgerRowsFor(v.id)).toHaveLength(1);
  });

  it('(iv) SUBSCRIPTION analogue: manual record-payment + pending receipt → confirm succeeds already-settled', async () => {
    const v = await makeSubscriptionVendor();
    const submitted = await req(
      'POST',
      `/subscriptions/vendor/${v.id}/submit-receipt`,
      v.ownerToken,
      {
        method: 'cash',
        amount: 500,
      },
    );
    expect([200, 201]).toContain(submitted.status);
    expect(submitted.body.kind).toBe('subscription');
    expect(submitted.body.status).toBe('pending');
    const receiptId = submitted.body.id;
    expect(await queueRowFor(receiptId)).toBeTruthy();
    // The owner records the same month's payment manually.
    const subId = await subscriptionIdFor(v.id);
    const recorded = await req(
      'POST',
      `/subscriptions/${subId}/record-payment`,
      admin,
      {
        method: 'cash',
      },
    );
    expect([200, 201]).toContain(recorded.status);
    expect(await ledgerRowsFor(v.id)).toHaveLength(1);
    // BEFORE THE FIX this confirm 409'd with «This month is already
    // paid for this vendor» and the receipt stayed pending.
    const confirmed = await req(
      'POST',
      `/subscriptions/receipts/${receiptId}/confirm`,
      admin,
      { reason: 'تحقق' },
    );
    expect([200, 201]).toContain(confirmed.status);
    expect(confirmed.body.status).toBe('confirmed');
    expect(confirmed.body.alreadySettled).toBe(true);
    expect(await queueRowFor(receiptId)).toBeUndefined();
    // Exactly ONE ledger row for the month — no second row from the
    // already-settled confirm.
    const rows = await ledgerRowsFor(v.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].kind).toBe('subscription');
    expect(Number(rows[0].amount)).toBeCloseTo(500, 2);
    // Audit trail intact: the money (subscription.paid) AND the
    // receipt resolution under its OWN action
    // ('subscription.receipt_already_settled': no money moves at this
    // confirm, so '*.receipt_confirmed' must NOT be written for it).
    const paid = await auditRowsFor(
      'subscription.paid',
      (r: ApiRow) => r.resourceId === subId,
    );
    expect(paid.length).toBeGreaterThanOrEqual(1);
    const receiptSettled = await auditRowsFor(
      'subscription.receipt_already_settled',
      (r: ApiRow) => r.resourceId === receiptId,
    );
    expect(receiptSettled).toHaveLength(1);
    expect(receiptSettled[0].details?.receiptMonth).toBe(curMonth());
    expect(receiptSettled[0].details?.settledVia).toBe('manual');
    const receiptConfirmed = await auditRowsFor(
      'subscription.receipt_confirmed',
      (r: ApiRow) => r.resourceId === receiptId,
    );
    expect(receiptConfirmed).toHaveLength(0);
  });

  it('reverse ordering (subscription): queue confirm first; record-payment buys a deliberate second rolling window, mark-cash-paid same month refuses', async () => {
    const v = await makeSubscriptionVendor();
    const submitted = await req(
      'POST',
      `/subscriptions/vendor/${v.id}/submit-receipt`,
      v.ownerToken,
      {
        method: 'cash',
        amount: 500,
      },
    );
    expect([200, 201]).toContain(submitted.status);
    const receiptId = submitted.body.id;
    const confirmed = await req(
      'POST',
      `/subscriptions/receipts/${receiptId}/confirm`,
      admin,
      { reason: 'تحقق' },
    );
    expect([200, 201]).toContain(confirmed.status);
    expect(confirmed.body.alreadySettled).toBeUndefined();
    expect(await ledgerRowsFor(v.id)).toHaveLength(1);
    const subId = await subscriptionIdFor(v.id);
    const view1 = await req('GET', `/subscriptions/vendor/${v.id}`, admin);
    const paidUntil1 = String(view1.body.subscriptionPaidUntil ?? '');
    expect(paidUntil1).toBeTruthy();
    // Money-adversarial-2 (موثّق في recordSubscriptionPayment):
    // مفيش حظر شهر تقويمي على record-payment — النموذج المتدحرج
    // يشتري نافذة من نهاية التغطية الحالية، فدفعة تانية مقصودة
    // (بمفتاح منع تكرار جديد) تشتري نافذة تانية وتتكدّس.
    const recorded = await req(
      'POST',
      `/subscriptions/${subId}/record-payment`,
      admin,
      {
        method: 'cash',
        idempotencyKey: `rf2-second-window-${Date.now()}`,
      },
    );
    expect([200, 201]).toContain(recorded.status);
    expect(await ledgerRowsFor(v.id)).toHaveLength(2);
    const view2 = await req('GET', `/subscriptions/vendor/${v.id}`, admin);
    const paidUntil2 = String(view2.body.subscriptionPaidUntil ?? '');
    const [py, pm, pd] = paidUntil1.split('-').map(Number);
    const lastDay = new Date(Date.UTC(py, pm + 1, 0)).getUTCDate();
    const expected2 = `${py + Math.floor(pm / 12)}-${String((pm % 12) + 1).padStart(2, '0')}-${String(Math.min(pd, lastDay)).padStart(2, '0')}`;
    expect(paidUntil2).toBe(expected2);
    // Money-adversarial-3: تكرار مطابق بلا مفتاح خلال 10 دقائق
    // يترفض صراحة (double-submit) — لا نافذة تالتة بالغلط.
    const dup = await req(
      'POST',
      `/subscriptions/${subId}/record-payment`,
      admin,
      {
        method: 'cash',
      },
    );
    expect(dup.status).toBe(409);
    expect(await ledgerRowsFor(v.id)).toHaveLength(2);
    // mark-cash-paid للشهر التقويمي نفسه يرفض كما هو (مسار شهري).
    const marked = await req(
      'POST',
      `/subscriptions/${subId}/mark-cash-paid`,
      admin,
      {
        periods: [curMonth()],
        method: 'cash',
      },
    );
    expect(marked.status).toBe(409);
    expect(String(marked.body.message ?? '')).toMatch(/مدفوع.*أصلًا/);
    expect(await ledgerRowsFor(v.id)).toHaveLength(2);
  });
});
