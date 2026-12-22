// Refund loop (Ahmed 2026-12-08 21:18 + clarifications 21:19 / 21:22) —
// دورة الاسترداد الكاملة: إلغاء من التاجر/المالك/الموظف (سبب إجباري)
// → المبلغ المدفوع فعلًا بس معتمد فورًا وينزل محفظة العميل بتفصيلة
// التاجر والطلب → التاجر يحوّل بنفس الوسيلة الأصلية ويرفق إثبات
// (رقم إيصال و/أو صورة) → العميل يأكّد «تم الاستلام» فتتصفّر المحفظة
// ويتسوّى الاسترداد، أو يقول «مستلمتش» فيتفتح نزاع (مسار S4) يحسمه
// المالك. التوفير الجزئي §7: التاجر يبلّغ العميل قبل التجهيز بأصناف
// غير متوفرة؛ العميل يقبل جزئيًا أو يرفض فيُلغى الطلب كله.
//
// Real HTTP against $API_BASE (default http://localhost:3000), exactly
// like receipt-antifraud.e2e-spec.ts: the local API must be running
// with a seeded DB (SEED=true). Every test creates its own fresh
// customers + orders, so it is safe to run alongside the other specs.
// The photo-hash check fetches the photo URL server-side, so the test
// server MUST be booted with ALLOW_LOOPBACK_RECEIPT_PHOTOS=1 (or
// NODE_ENV=test) — same as the S4 photo tests.
import * as http from 'http';
type ApiRow = {
  [key: string]: unknown;
  amount: number;
  approveBody: ApiRow;
  balance: number;
  body: string;
  booking: ApiRow;
  bookingId: string;
  bookingNumber: string;
  byVendor: ApiRow[];
  cancelledItems: ApiRow[];
  code: string;
  company: ApiRow;
  courier: ApiRow;
  customer: ApiRow;
  data: ApiRow;
  date: string;
  depositAmount: number;
  disputeReason: string;
  disputeTicketId: string;
  doctor: ApiRow;
  employee: ApiRow;
  entries: ApiRow[];
  etisalat: string;
  extras: ApiRow[];
  groupOrderIds: string[];
  id: string;
  items: ApiRow[];
  kind: string;
  length: number;
  lines: ApiRow[];
  lineTotal: number;
  name: string;
  nameAr: string;
  netSales: number;
  no: unknown;
  number: unknown;
  offer: ApiRow;
  onlinePayableTotal: number;
  orange: string;
  order: ApiRow;
  orderDetail: ApiRow;
  orderId: string;
  orderNumber: string;
  originalTotal: number;
  owed: number;
  owner: ApiRow;
  ownerToken: string;
  paid: number;
  paidAmount: number;
  partialOffer: ApiRow;
  patient: ApiRow;
  paymentStatus: string;
  payoutMethod: string;
  payoutState: string;
  pendingRefundDeductions: ApiRow;
  perVendor: unknown;
  phone: string;
  price: number;
  priceAr: string;
  product: ApiRow;
  product2: ApiRow;
  productId: string;
  proofImageSha: unknown;
  proofImageUrl: string;
  proofSubmittedAt: unknown;
  proposedRefund: number;
  receiptNumber: string;
  refund: ApiRow;
  refunded: number;
  refundRequestId: string;
  requestNumber: string;
  rule: string;
  settledCustomerTotal: number;
  slug: string;
  status: string;
  stock: number;
  storageFailedPaths: string[];
  teamMemberships: ApiRow[];
  titleAr: string;
  token: string;
  total: number;
  totalPrice: number;
  totals: ApiRow;
  url: string;
  user: ApiRow;
  userId: string;
  vendor: ApiRow;
  vendorId: string;
  vendorName: string;
  vodafone: string;
  walletBalancesOwed: number;
  walletNames: ApiRow;
  wallets: ApiRow;
  we: string;
  writeHead: unknown;
};
function asRows(value: unknown): ApiRow[] {
  return Array.isArray(value) ? (value as ApiRow[]) : [];
}
function mustRow<T>(row: T | undefined): T {
  if (!row) throw new Error('expected API row to exist');
  return row;
}

jest.setTimeout(30000);

const BASE = process.env.API_BASE || 'http://localhost:3000';
// Uploads-extra P2-1: receipt/proof photos must be app-issued
// private refs for the submitter (fake storage = SUPABASE_URL).
const receiptRef = (
  token: string,
  file = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jpg',
): string => {
  const sub = (
    JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()) as {
      sub: string;
    }
  ).sub;
  const base =
    process.env.E2E_STORAGE_BASE ||
    `http://127.0.0.1:${process.env.FAKE_STORAGE_PORT || 3865}`;
  return `${base}/storage/v1/object/photos-private/receipt/${sub}/${file}`;
};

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

function seedPassword(): string {
  const pw = process.env.SEED_DEFAULT_PASSWORD;
  if (!pw)
    throw new Error('SEED_DEFAULT_PASSWORD env var is required (R35 D-40)');
  return pw;
}

let phoneSeq = 0;
let receiptSeq = 0;
const receiptNo = (tag = 'RL') => `${tag}-${Date.now()}-${receiptSeq++}`;
// Per-run salt: /auth/register is idempotent on an existing phone, so
// a phone reused from an earlier run against the SAME throwaway DB
// would silently return the OLD customer — with his wallet credit —
// and the next order would auto-confirm as paid (R35 zero-amount
// rule), breaking makePaidOrder. The salt makes every run's phones
// unique; the counter makes them unique inside the run.
const PHONE_SALT = String(Math.floor(Math.random() * 9000) + 1000);
async function freshCustomer(): Promise<ApiRow> {
  const phone = `010${PHONE_SALT}${String(phoneSeq++).padStart(4, '0')}`;
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'Refund loop test user عام',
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
  return { id: body.id, token: v.body.token, phone } as ApiRow;
}

async function seedLogin(phone: string, password: string): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password,
  });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token;
}
const vendorToken = () => seedLogin('01000000001', String(seedPassword()));

async function seededRestaurant(): Promise<ApiRow> {
  const vendors = await get('/vendors');
  expect(vendors.status).toBe(200);
  const vendor = mustRow(
    asRows(asRows(vendors.body)).find((v) => v.nameAr.includes('الشيف')),
  );
  expect(vendor).toBeTruthy();
  const prods = await get(`/vendors/${vendor.id}/products`);
  expect(prods.status).toBe(200);
  // Pick the two highest-stock products: repeated runs deplete stock,
  // and restock them so the suite stays re-runnable on the same DB.
  const sorted = [...asRows(prods.body)].sort(
    (a, b) => Number(b.stock ?? 0) - Number(a.stock ?? 0),
  );
  expect(sorted.length).toBeGreaterThanOrEqual(2);
  const vTok = await vendorToken();
  for (const p of sorted.slice(0, 2)) {
    const restock = await req('PATCH', `/products/${p.id}`, vTok, {
      stock: 100,
    });
    expect([200, 201]).toContain(restock.status);
  }
  return { vendor, product: sorted[0], product2: sorted[1] } as ApiRow;
}

async function makeOrder(
  token: string,
  vendorId: string,
  items: { productId: string; quantity: number }[],
  method: string,
) {
  const { status, body } = await req('POST', '/orders', token, {
    vendorId,
    items,
    deliveryType: 'delivery',
    paymentMethod: method,
    place: 'ديرب نجم',
  });
  expect([200, 201]).toContain(status);
  expect(body.id).toBeTruthy();
  expect(body.orderNumber).toBeTruthy();
  return body;
}

async function makePaidOrder(
  customerToken: string,
  vTok: string,
  vendorId: string,
  productId: string,
) {
  const order = await makeOrder(
    customerToken,
    vendorId,
    [{ productId, quantity: 1 }],
    'instapay',
  );
  const sub = await req('POST', `/orders/${order.id}/receipt`, customerToken, {
    method: 'instapay',
    receiptNumber: receiptNo(),
    amount: Number(order.onlinePayableTotal),
  });
  expect([200, 201]).toContain(sub.status);
  expect(sub.body.paymentStatus).toBe('receipt_submitted');
  const conf = await req('POST', `/orders/${order.id}/confirm-receipt`, vTok);
  expect([200, 201]).toContain(conf.status);
  expect(conf.body.paymentStatus).toBe('paid');
  expect(conf.body.status).toBe('confirmed');
  return order;
}

// Dyn25 spec-debt (depths allowlist): proofImageSha is owner-only and
// disputeTicketId is owner+vendor only — the customer view must NOT
// carry them. Read the same refund as each viewer and pin both sides.
async function refundAs(token: string, refundId: string) {
  const r = await req('GET', `/refunds/${refundId}`, token);
  expect(r.status).toBe(200);
  return r.body;
}
async function refundsMine(token: string) {
  const r = await req('GET', '/refunds/mine', token);
  expect(r.status).toBe(200);
  const list = Array.isArray(r.body) ? asRows(r.body) : (r.body.items ?? []);
  expect(Array.isArray(list)).toBe(true);
  return asRows(list);
}
// المرتجع السالب + قاعدة الإشعارات (2026-12-08): جرس كل طرف.
async function bell(token: string) {
  const r = await req('GET', '/notifications?limit=100', token);
  expect(r.status).toBe(200);
  return asRows(r.body);
}
function findNote(rows: ApiRow[], key: string, id: string, titleAr: string) {
  return rows.find(
    (n: ApiRow) => n.data?.[key] === id && n.titleAr === titleAr,
  );
}
// تقرير المالية الكامل (بلا فلاتر تاريخ = كل السطور) + صف التاجر + سطر برقمه.
async function financeReport(token: string) {
  const r = await req('GET', '/finance/report', token);
  expect(r.status).toBe(200);
  return r.body;
}
function vendorRow(report: ApiRow, vendorId: string) {
  return (report.byVendor || []).find((row: ApiRow) => row.id === vendorId);
}
function reportLine(report: ApiRow, no: string) {
  return (report.lines || []).find((l: ApiRow) => l.no === no);
}

async function walletMine(token: string) {
  const r = await req('GET', '/wallet/mine', token);
  expect(r.status).toBe(200);
  return r.body;
}

function walletBalanceFor(wallet: ApiRow, vendorId: string): number {
  // No per-vendor wallet row yet means a zero balance, not an error.
  const pv = asRows(wallet.perVendor).find(
    (p: ApiRow) => p.vendorId === vendorId,
  );
  return pv ? Number(pv.balance) : 0;
}

// doCancelOrder / cancelBooking return a SHAPED refund block whose id
// field is `refundRequestId` (presentRefund rows carry `id` instead).
function cancelRefundId(cancelBody: Partial<ApiRow>): string {
  return (cancelBody?.refund?.refundRequestId ??
    cancelBody?.refund?.id) as string;
}

// A customer who just received a refund has wallet credit that the
// next order auto-applies (R35 zero-amount rule) — a second paid order
// for the SAME customer would auto-confirm and break makePaidOrder.
// Every second paid order in a test therefore uses a fresh customer.

async function createRole(token: string, name: string, permissions: string[]) {
  const { status, body } = await req('POST', '/admin/roles', token, {
    name,
    permissions,
    description: 'refund-loop e2e role',
  });
  expect(status).toBe(201);
  expect(body.id).toBeTruthy();
  return body;
}

async function assignRole(
  token: string,
  userId: string,
  customRoleId: string | null,
  scopeVendorId?: string | null,
) {
  const { status } = await req(
    'POST',
    `/admin/users/${userId}/assign-role`,
    token,
    { customRoleId, scopeVendorId: scopeVendorId ?? null },
  );
  expect([200, 201]).toContain(status);
}

// Tiny local image server: the payout-proof photo hash check fetches
// the photo URL server-side (same rule as S4). Bytes are derived from
// the tag AND a per-run salt, so every test uses its OWN image and the
// global photo-hash dedup never collides across tests or runs.
let imgServer: http.Server;
const IMG_SALT = `${Date.now().toString(36)}-${Math.floor(Math.random() * 1e9).toString(36)}`;

describe('Refund loop — cancel, wallet credit, payout proof, confirm, dispute, partial offer', () => {
  beforeAll(async () => {
    imgServer = http.createServer((rq, rs) => {
      const m = /^\/receipt-([A-Za-z0-9-]+)\.png$/.exec(rq.url || '');
      if (m) {
        const body = Buffer.concat([
          Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
          Buffer.from(`refund-loop-receipt-${IMG_SALT}-${m[1]}`, 'utf8'),
        ]);
        rs.writeHead(200, { 'Content-Type': 'image/png' });
        rs.end(body);
        return;
      }
      rs.writeHead(404);
      rs.end();
    });
    await new Promise<void>((resolve) =>
      imgServer.listen(0, '127.0.0.1', () => resolve()),
    );
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => imgServer.close(() => resolve()));
  });

  it('vendor cancel of a PAID order: reason mandatory, refund auto-approved, wallet credited, vendor debt in settlement, wallet row carries the full order detail', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const vTok = await vendorToken();
    const order = await makePaidOrder(
      customer.token,
      vTok,
      vendor.id,
      product.id,
    );
    const paidTotal = Number(order.total);
    expect(paidTotal).toBeGreaterThan(0);

    // §1 — a reason is mandatory for a staff cancel of a paid order.
    const noReason = await req('POST', `/orders/${order.id}/cancel`, vTok, {});
    expect(noReason.status).toBe(400);

    const cancel = await req('POST', `/orders/${order.id}/cancel`, vTok, {
      reason: 'المنتج خلص من المخزن',
    });
    expect([200, 201]).toContain(cancel.status);
    expect(cancel.body.status).toBe('cancelled');
    expect(cancel.body.refund).toBeTruthy();
    expect(Number(cancel.body.refund.amount)).toBe(paidTotal);
    expect(cancel.body.refund.status).toBe('approved');
    expect(cancel.body.refund.requestNumber).toBeTruthy();

    // §2 — the wallet row carries amount + vendor + order number +
    // order details (items, date, original amount) — «كل جنيه من مين
    // وعن إيه».
    const mine = await refundsMine(customer.token);
    const rf = mustRow(mine.find((r: ApiRow) => r.orderId === order.id));
    expect(rf).toBeTruthy();
    expect(Number(rf.amount)).toBe(paidTotal);
    expect(rf.status).toBe('approved');
    expect(rf.payoutState).toBe('awaiting_vendor_payment');
    expect(rf.vendorName).toBeTruthy();
    expect(rf.orderNumber).toBe(order.orderNumber);
    expect(rf.orderDetail).toBeTruthy();
    expect(String(rf.orderDetail.number)).toBe(order.orderNumber);
    expect(Number(rf.orderDetail.originalTotal)).toBe(paidTotal);
    expect(rf.orderDetail.date).toBeTruthy();
    expect(Array.isArray(rf.orderDetail.items)).toBe(true);
    expect(rf.orderDetail.items.length).toBeGreaterThan(0);
    expect(rf.orderDetail.items[0].name).toBeTruthy();
    expect(Number(rf.orderDetail.items[0].lineTotal)).toBeGreaterThan(0);

    // The money is actually in the wallet, per vendor.
    const wallet = await walletMine(customer.token);
    expect(walletBalanceFor(wallet, vendor.id)).toBe(paidTotal);
    expect(Number(wallet.totalBalance)).toBe(paidTotal);
    // And it shows in the «awaiting» section, not only in pending.
    expect(Array.isArray(wallet.awaitingRefunds)).toBe(true);
    expect(
      asRows(wallet.awaitingRefunds).some(
        (r: ApiRow) => r.requestNumber === rf.requestNumber,
      ),
    ).toBe(true);

    // The vendor owes it: pending deduction + wallet balance owed.
    const st = await req('GET', `/refunds/settlement/${vendor.id}`, vTok);
    expect(st.status).toBe(200);
    expect(
      st.body.pendingRefundDeductions.items.some(
        (r: ApiRow) => r.requestNumber === rf.requestNumber,
      ),
    ).toBe(true);
    expect(
      Number(st.body.pendingRefundDeductions.total),
    ).toBeGreaterThanOrEqual(paidTotal);
    const owed = mustRow(
      asRows(st.body.walletBalancesOwed).find(
        (o: ApiRow) => o.userId === customer.id,
      ),
    );
    expect(owed).toBeTruthy();
    expect(Number(owed.balance)).toBe(paidTotal);
  }, 30000);

  it('authorized scoped employee cancels (auto-approved); employee WITHOUT orders.cancel gets 403', async () => {
    const { vendor, product } = await seededRestaurant();
    const admin = await ownerToken();
    const customer = await freshCustomer();
    const vTok = await vendorToken();

    // Scoped employee WITH the permission, scoped to this vendor.
    const staff = await freshCustomer();
    const role = await createRole(admin, `refund-loop-emp-${Date.now()}`, [
      'orders.cancel',
      'orders.view',
    ]);
    await assignRole(admin, staff.id, role.id, vendor.id);
    const order = await makePaidOrder(
      customer.token,
      vTok,
      vendor.id,
      product.id,
    );
    const cancel = await req(
      'POST',
      `/orders/${order.id}/cancel`,
      staff.token,
      { reason: 'أمر إداري — إلغاء من الموظف المخول' },
    );
    expect([200, 201]).toContain(cancel.status);
    expect(cancel.body.refund?.status).toBe('approved');
    expect(Number(cancel.body.refund?.amount)).toBe(Number(order.total));

    // Employee with a role that has NO orders.cancel → 403 at the guard.
    // A FRESH customer for the second order (the first customer's
    // wallet now holds the auto-approved refund — see helper note).
    const customer2 = await freshCustomer();
    const staff2 = await freshCustomer();
    const role2 = await createRole(admin, `refund-loop-emp2-${Date.now()}`, [
      'orders.view',
    ]);
    await assignRole(admin, staff2.id, role2.id, vendor.id);
    const order2 = await makePaidOrder(
      customer2.token,
      vTok,
      vendor.id,
      product.id,
    );
    const denied = await req(
      'POST',
      `/orders/${order2.id}/cancel`,
      staff2.token,
      { reason: 'محاولة بلا صلاحية' },
    );
    expect(denied.status).toBe(403);
    // The order is untouched — the customer can still see it live.
    const mine2 = await req('GET', '/orders/mine', customer2.token);
    expect(mine2.status).toBe(200);
    const stillLive = mustRow(
      (Array.isArray(mine2.body)
        ? asRows(mine2.body)
        : (mine2.body.items ?? [])
      ).find((o: ApiRow) => o.id === order2.id),
    );
    expect(stillLive).toBeTruthy();
    expect(stillLive.status).not.toBe('cancelled');
  }, 30000);

  it('owner cancel auto-approves; CUSTOMER cancel stays pending and the wallet does not move', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const vTok = await vendorToken();
    const admin = await ownerToken();

    const orderOwner = await makePaidOrder(
      customer.token,
      vTok,
      vendor.id,
      product.id,
    );
    const oc = await req('POST', `/orders/${orderOwner.id}/cancel`, admin, {
      reason: 'إلغاء من المالك',
    });
    expect([200, 201]).toContain(oc.status);
    expect(oc.body.refund?.status).toBe('approved');
    expect(Number(oc.body.refund?.amount)).toBe(Number(orderOwner.total));

    // A FRESH customer for the customer-cancel leg (the first
    // customer's wallet now holds the owner-cancel refund).
    const customer2 = await freshCustomer();
    const orderCust = await makePaidOrder(
      customer2.token,
      vTok,
      vendor.id,
      product.id,
    );
    const before = await walletMine(customer2.token);
    const cc = await req(
      'POST',
      `/orders/${orderCust.id}/cancel`,
      customer2.token,
      {},
    );
    expect([200, 201]).toContain(cc.status);
    expect(cc.body.refund?.status).toBe('pending');
    expect(Number(cc.body.refund?.amount)).toBe(Number(orderCust.total));
    // R14-B2 behaviour preserved: no wallet movement before approval.
    const after = await walletMine(customer2.token);
    expect(walletBalanceFor(after, vendor.id)).toBe(
      walletBalanceFor(before, vendor.id),
    );
  }, 30000);

  it('payout proof: wrong method 400, duplicate receipt number 409, photo-only proof works, confirm without proof 400', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const vTok = await vendorToken();
    const order = await makePaidOrder(
      customer.token,
      vTok,
      vendor.id,
      product.id,
    );
    const cancel = await req('POST', `/orders/${order.id}/cancel`, vTok, {
      reason: 'مش متوفر',
    });
    expect([200, 201]).toContain(cancel.status);
    const refundId = cancelRefundId(cancel.body);
    expect(refundId).toBeTruthy();

    // Confirm before any proof → 400.
    const earlyConfirm = await req(
      'POST',
      `/refunds/${refundId}/confirm-received`,
      customer.token,
    );
    expect(earlyConfirm.status).toBe(400);

    // The order was paid by instapay — proof on another method → 400
    // (S4 same-method pin: the refund goes back on the original method).
    const wrongMethod = await req(
      'POST',
      `/refunds/${refundId}/payout-proof`,
      vTok,
      {
        receiptNumber: receiptNo('RL-WRONG'),
        payoutMethod: 'bank_transfer',
      },
    );
    expect(wrongMethod.status).toBe(400);

    // Receipt number on the pinned method → the customer sees it.
    const proofNo = receiptNo('RL-PAY');
    const proof = await req('POST', `/refunds/${refundId}/payout-proof`, vTok, {
      receiptNumber: proofNo,
      payoutMethod: 'instapay',
      proofNote: 'حوّلت من إنستاباي',
    });
    expect([200, 201]).toContain(proof.status);
    expect(proof.body.status).toBe('approved');
    expect(proof.body.payoutState).toBe('awaiting_customer_confirmation');
    expect(proof.body.receiptNumber).toBe(proofNo);
    expect(proof.body.payoutMethod).toBe('instapay');
    expect(proof.body.proofSubmittedAt).toBeTruthy();

    // The SAME receipt number on the SAME method for another refund
    // → 400 (S4 uniqueness, per method). Fresh customer: the first
    // customer's wallet now holds this refund.
    const customer2 = await freshCustomer();
    const order2 = await makePaidOrder(
      customer2.token,
      vTok,
      vendor.id,
      product.id,
    );
    const cancel2 = await req('POST', `/orders/${order2.id}/cancel`, vTok, {
      reason: 'مش متوفر',
    });
    const refund2Id = cancelRefundId(cancel2.body);
    const dup = await req('POST', `/refunds/${refund2Id}/payout-proof`, vTok, {
      receiptNumber: proofNo,
      payoutMethod: 'instapay',
    });
    expect(dup.status).toBe(409);

    // Photo-only proof (no number) works on the second refund.
    const photo = await req(
      'POST',
      `/refunds/${refund2Id}/payout-proof`,
      vTok,
      {
        proofImageUrl: receiptRef(vTok),
        payoutMethod: 'instapay',
      },
    );
    expect([200, 201]).toContain(photo.status);
    expect(photo.body.payoutState).toBe('awaiting_customer_confirmation');
    expect(photo.body.proofImageUrl).toBeTruthy();
    // Allowlist: the vendor (submitter) never sees the internal hash;
    // the owner does, and it is really stored.
    expect(photo.body.proofImageSha ?? null).toBeNull();
    const admin = await ownerToken();
    const ownerView = await refundAs(admin, refund2Id);
    expect(ownerView.proofImageSha).toBeTruthy();
    const customerView = await refundAs(customer2.token, refund2Id);
    expect(customerView.proofImageSha ?? null).toBeNull();
    expect(customerView.proofImageUrl).toBeTruthy();
  }, 30000);

  it('customer confirms receipt → wallet zeroes, refund settled_customer, vendor debt cleared, second confirm is idempotent', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const vTok = await vendorToken();
    const admin = await ownerToken();
    const order = await makePaidOrder(
      customer.token,
      vTok,
      vendor.id,
      product.id,
    );
    const paidTotal = Number(order.total);
    // صافي مبيعات التاجر قبل الإلغاء (لإثبات أن المرتجع يفضل مخصومًا بعد التأكيد).
    const beforeNet = Number(
      vendorRow(await financeReport(admin), vendor.id)?.netSales ?? 0,
    );
    const cancel = await req('POST', `/orders/${order.id}/cancel`, vTok, {
      reason: 'مش متوفر',
    });
    const refundId = cancelRefundId(cancel.body);
    const proof = await req('POST', `/refunds/${refundId}/payout-proof`, vTok, {
      receiptNumber: receiptNo('RL-CONF'),
      payoutMethod: 'instapay',
    });
    expect([200, 201]).toContain(proof.status);
    expect(walletBalanceFor(await walletMine(customer.token), vendor.id)).toBe(
      paidTotal,
    );

    const confirm = await req(
      'POST',
      `/refunds/${refundId}/confirm-received`,
      customer.token,
    );
    expect([200, 201]).toContain(confirm.status);
    expect(confirm.body.status).toBe('settled_customer');
    expect(confirm.body.payoutState).toBe('settled');

    // The wallet is zero for this vendor — no money outstanding.
    const wallet = await walletMine(customer.token);
    expect(walletBalanceFor(wallet, vendor.id)).toBe(0);
    // The ledger carries the vendor_payout debit.
    const entry = mustRow(
      (wallet.entries || []).find(
        (e: ApiRow) =>
          e.refundRequestId === refundId && e.kind === 'vendor_payout',
      ),
    );
    expect(entry).toBeTruthy();
    expect(Number(entry.amount)).toBe(-paidTotal);

    // Second confirm → same settled row, no second debit.
    const again = await req(
      'POST',
      `/refunds/${refundId}/confirm-received`,
      customer.token,
    );
    expect([200, 201]).toContain(again.status);
    expect(again.body.status).toBe('settled_customer');
    const wallet2 = await walletMine(customer.token);
    expect(walletBalanceFor(wallet2, vendor.id)).toBe(0);
    expect(
      (wallet2.entries || []).filter(
        (e: ApiRow) =>
          e.refundRequestId === refundId && e.kind === 'vendor_payout',
      ).length,
    ).toBe(1);

    // The vendor settlement no longer lists it as a pending deduction.
    const st = await req('GET', `/refunds/settlement/${vendor.id}`, vTok);
    expect(st.status).toBe(200);
    expect(
      st.body.pendingRefundDeductions.items.some(
        (r: ApiRow) => r.requestNumber === cancel.body.refund.requestNumber,
      ),
    ).toBe(false);
    expect(Number(st.body.totals.settledCustomerTotal)).toBeGreaterThanOrEqual(
      paidTotal,
    );

    // المبيعات تفضل مخصومة بعد التسوية النهائية — تأكيد العميل «تم»
    // لا يرجّع المرتجع السالب.
    const rowAfter = mustRow(vendorRow(await financeReport(admin), vendor.id));
    expect(Number(rowAfter.netSales) - beforeNet).toBe(-paidTotal);
  }, 30000);

  it('customer says «مستلمتش» → dispute + ticket; owner upholds → back to approved with proof cleared; vendor re-pays, customer confirms → settled', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const vTok = await vendorToken();
    const admin = await ownerToken();
    const order = await makePaidOrder(
      customer.token,
      vTok,
      vendor.id,
      product.id,
    );
    const paidTotal = Number(order.total);
    const cancel = await req('POST', `/orders/${order.id}/cancel`, vTok, {
      reason: 'مش متوفر',
    });
    const refundId = cancelRefundId(cancel.body);
    await req('POST', `/refunds/${refundId}/payout-proof`, vTok, {
      receiptNumber: receiptNo('RL-DISP'),
      payoutMethod: 'instapay',
    });

    const dispute = await req(
      'POST',
      `/refunds/${refundId}/dispute-not-received`,
      customer.token,
      { reason: 'مفيش فلوس وصلت' },
    );
    expect([200, 201]).toContain(dispute.status);
    expect(dispute.body.status).toBe('disputed');
    expect(dispute.body.payoutState).toBe('disputed');
    // Allowlist: the customer view carries NO disputeTicketId; the
    // owner and the vendor (ticket parties) read it from their views.
    expect(dispute.body.disputeTicketId ?? null).toBeNull();
    const ownerRefund = await refundAs(admin, refundId);
    const disputeTicketId = ownerRefund.disputeTicketId;
    expect(disputeTicketId).toBeTruthy();
    const vendorRefund = await refundAs(vTok, refundId);
    expect(vendorRefund.disputeTicketId).toBe(disputeTicketId);
    expect(dispute.body.disputeReason).toBe('مفيش فلوس وصلت');
    // The money is still in the wallet while disputed — it is owed.
    expect(walletBalanceFor(await walletMine(customer.token), vendor.id)).toBe(
      paidTotal,
    );

    // The ticket exists for the owner.
    const ticket = await req('GET', `/tickets/${disputeTicketId}`, admin);
    expect(ticket.status).toBe(200);
    expect(ticket.body.status).toBe('new');

    // Owner upholds the customer: back to approved, proof cleared —
    // the vendor must pay again (or the customer spends the credit).
    const upheld = await req(
      'POST',
      `/refunds/disputes/${disputeTicketId}/resolve`,
      admin,
      { upheld: true, note: 'الإيصال غير مقنع' },
    );
    expect([200, 201]).toContain(upheld.status);
    expect(upheld.body.status).toBe('approved');
    expect(upheld.body.payoutState).toBe('awaiting_vendor_payment');
    expect(upheld.body.receiptNumber ?? null).toBeNull();
    expect(upheld.body.proofSubmittedAt ?? null).toBeNull();

    // Vendor pays again (new receipt number) and the customer confirms.
    const proof2 = await req(
      'POST',
      `/refunds/${refundId}/payout-proof`,
      vTok,
      {
        receiptNumber: receiptNo('RL-DISP2'),
        payoutMethod: 'instapay',
      },
    );
    expect([200, 201]).toContain(proof2.status);
    const confirm = await req(
      'POST',
      `/refunds/${refundId}/confirm-received`,
      customer.token,
    );
    expect(confirm.body.status).toBe('settled_customer');
    expect(walletBalanceFor(await walletMine(customer.token), vendor.id)).toBe(
      0,
    );
  }, 30000);

  it('dispute after proof + owner rejects (vendor right) → settled, wallet zeroed', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const vTok = await vendorToken();
    const admin = await ownerToken();
    const order = await makePaidOrder(
      customer.token,
      vTok,
      vendor.id,
      product.id,
    );
    const paidTotal = Number(order.total);
    const cancel = await req('POST', `/orders/${order.id}/cancel`, vTok, {
      reason: 'مش متوفر',
    });
    const refundId = cancelRefundId(cancel.body);

    // Finance audit #19: dispute only after payout proof exists.
    const early = await req(
      'POST',
      `/refunds/${refundId}/dispute-not-received`,
      customer.token,
      { reason: 'بدري' },
    );
    expect(early.status).toBe(400);
    const proof = await req('POST', `/refunds/${refundId}/payout-proof`, vTok, {
      receiptNumber: receiptNo('RL-DISP-REJ'),
      payoutMethod: 'instapay',
    });
    expect([200, 201]).toContain(proof.status);
    const dispute = await req(
      'POST',
      `/refunds/${refundId}/dispute-not-received`,
      customer.token,
      { reason: 'التاجر مدفعش أصلًا' },
    );
    expect([200, 201]).toContain(dispute.status);
    expect(dispute.body.status).toBe('disputed');
    expect(dispute.body.disputeTicketId ?? null).toBeNull();
    const disputeTicketId = (await refundAs(admin, refundId)).disputeTicketId;
    expect(disputeTicketId).toBeTruthy();

    // Owner rejects the dispute (vendor right): settled like a confirm.
    const rejected = await req(
      'POST',
      `/refunds/disputes/${disputeTicketId}/resolve`,
      admin,
      { upheld: false, note: 'التحويل موثّق عند التاجر' },
    );
    expect([200, 201]).toContain(rejected.status);
    expect(rejected.body.status).toBe('settled_customer');
    expect(walletBalanceFor(await walletMine(customer.token), vendor.id)).toBe(
      0,
    );
    const wallet = await walletMine(customer.token);
    expect(
      (wallet.entries || []).some(
        (e: ApiRow) =>
          e.refundRequestId === refundId &&
          e.kind === 'vendor_payout' &&
          Number(e.amount) === -paidTotal,
      ),
    ).toBe(true);
  }, 30000);

  it('partial offer §7: propose before prep → customer sees it; accept → items removed, partial refund auto-approved with cancelled-item detail; reject → full cancel + full refund', async () => {
    const { vendor, product, product2 } = await seededRestaurant();
    const customer = await freshCustomer();
    const vTok = await vendorToken();
    const admin = await ownerToken();

    // --- Accept path ---
    const order = await makeOrder(
      customer.token,
      vendor.id,
      [
        { productId: product.id, quantity: 1 },
        { productId: product2.id, quantity: 1 },
      ],
      'instapay',
    );
    const sub = await req(
      'POST',
      `/orders/${order.id}/receipt`,
      customer.token,
      {
        method: 'instapay',
        receiptNumber: receiptNo('RL-PO'),
        amount: Number(order.onlinePayableTotal),
      },
    );
    expect([200, 201]).toContain(sub.status);
    const conf = await req('POST', `/orders/${order.id}/confirm-receipt`, vTok);
    expect(conf.body.paymentStatus).toBe('paid');
    const originalTotal = Number(order.total);
    const unavailablePrice = Number(product2.price ?? product2.priceAr ?? 0);
    expect(unavailablePrice).toBeGreaterThan(0);

    // Vendor notifies the customer BEFORE preparing (never prepares
    // without notifying): available + unavailable + proposed refund.
    const offer = await req('POST', `/orders/${order.id}/partial-offer`, vTok, {
      items: [{ productId: product2.id, quantity: 1 }],
      note: 'الصنف ده خلص من المورد',
    });
    expect([200, 201]).toContain(offer.status);
    expect(offer.body.status).toBe('pending');
    expect(Number(offer.body.proposedRefund)).toBeGreaterThan(0);
    expect(
      offer.body.items.some((i: ApiRow) => i.productId === product2.id),
    ).toBe(true);
    expect(
      offer.body.items.some((i: ApiRow) => i.productId === product.id),
    ).toBe(false);

    // Second pending offer on the same order → 409.
    const second = await req(
      'POST',
      `/orders/${order.id}/partial-offer`,
      vTok,
      {
        items: [{ productId: product.id, quantity: 1 }],
      },
    );
    expect(second.status).toBe(409);

    // Preparing while an offer is pending → 400 (notify first).
    const prepBlocked = await req('PATCH', `/orders/${order.id}/status`, vTok, {
      status: 'preparing',
    });
    expect(prepBlocked.status).toBe(400);

    // The customer sees the pending offer (available + unavailable +
    // proposed refund) on the order.
    const seen = await req(
      'GET',
      `/orders/${order.id}/partial-offer`,
      customer.token,
    );
    expect(seen.status).toBe(200);
    expect(seen.body.offer?.status).toBe('pending');
    expect(Number(seen.body.offer?.proposedRefund)).toBeGreaterThan(0);

    // Customer accepts the partial: only the unavailable item is
    // cancelled; its amount follows the refund loop.
    const accept = await req(
      'POST',
      `/partial-offers/${offer.body.id}/respond`,
      customer.token,
      { accept: true },
    );
    expect([200, 201]).toContain(accept.status);
    expect(accept.body.partialOffer?.status).toBe('accepted');
    expect(accept.body.refund).toBeTruthy();
    expect(accept.body.refund.status).toBe('approved');
    expect(Number(accept.body.refund.amount)).toBeGreaterThan(0);
    expect(accept.body.refund.rule).toBe('partial_items_unavailable');
    // The order total dropped by the refunded amount; the original
    // amount is still visible on the refund row.
    expect(Number(accept.body.total)).toBe(
      originalTotal - Number(accept.body.refund.amount),
    );
    const mine = await refundsMine(customer.token);
    const rf = mustRow(mine.find((r: ApiRow) => r.orderId === order.id));
    expect(rf).toBeTruthy();
    expect(rf.status).toBe('approved');
    expect(Number(rf.orderDetail.originalTotal)).toBe(originalTotal);
    expect(Array.isArray(rf.cancelledItems)).toBe(true);
    expect(
      rf.cancelledItems.some((i: ApiRow) => i.productId === product2.id),
    ).toBe(true);
    // The partial credit is in the wallet.
    expect(walletBalanceFor(await walletMine(customer.token), vendor.id)).toBe(
      Number(accept.body.refund.amount),
    );
    // سطر الطلب في التقرير: مدفوع = الإجمالي الأصلي المستلم، والمسترد
    // = مبلغ القبول الجزئي مرة واحدة، والصافي = ما يحتفظ به التاجر.
    const rep = await financeReport(admin);
    const line = mustRow(reportLine(rep, order.orderNumber));
    expect(line).toBeTruthy();
    expect(Number(line.paid)).toBe(originalTotal);
    expect(Number(line.refunded)).toBe(Number(accept.body.refund.amount));
    expect(Number(line.netSales)).toBe(
      originalTotal - Number(accept.body.refund.amount),
    );

    // --- Reject path: full cancel + full refund ---
    // Fresh customer: the first customer's wallet now holds the
    // partial refund from the accept leg. Dyn25 spec-debt (P1-7): a
    // partial offer removing EVERY unit is refused (that is a full
    // cancel with its refund cycle, not a live empty order carrying
    // a delivery fee) — pin the 400 on the multi-item order, then
    // offer removing ONE item and reject it.
    const customer2 = await freshCustomer();
    const order2 = await makeOrder(
      customer2.token,
      vendor.id,
      [
        { productId: product.id, quantity: 1 },
        { productId: product2.id, quantity: 1 },
      ],
      'instapay',
    );
    const sub2 = await req(
      'POST',
      `/orders/${order2.id}/receipt`,
      customer2.token,
      {
        method: 'instapay',
        receiptNumber: receiptNo('RL-PO2'),
        amount: Number(order2.onlinePayableTotal),
      },
    );
    expect([200, 201]).toContain(sub2.status);
    const conf2 = await req(
      'POST',
      `/orders/${order2.id}/confirm-receipt`,
      vTok,
    );
    expect(conf2.body.paymentStatus).toBe('paid');
    const total2 = Number(order2.total);
    const removeAll = await req(
      'POST',
      `/orders/${order2.id}/partial-offer`,
      vTok,
      {
        items: [
          { productId: product.id, quantity: 1 },
          { productId: product2.id, quantity: 1 },
        ],
      },
    );
    expect(removeAll.status).toBe(400);
    const offer2 = await req(
      'POST',
      `/orders/${order2.id}/partial-offer`,
      vTok,
      {
        items: [{ productId: product2.id, quantity: 1 }],
      },
    );
    expect([200, 201]).toContain(offer2.status);
    const reject = await req(
      'POST',
      `/partial-offers/${offer2.body.id}/respond`,
      customer2.token,
      { accept: false },
    );
    expect([200, 201]).toContain(reject.status);
    expect(reject.body.partialOffer?.status).toBe('rejected');
    expect(reject.body.status).toBe('cancelled');
    expect(reject.body.refund?.status).toBe('approved');
    expect(Number(reject.body.refund?.amount)).toBe(total2);
  }, 60000);

  it('partial offer §7: propose after preparing → 400', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const vTok = await vendorToken();
    const order = await makePaidOrder(
      customer.token,
      vTok,
      vendor.id,
      product.id,
    );
    const prep = await req('PATCH', `/orders/${order.id}/status`, vTok, {
      status: 'preparing',
    });
    expect([200, 201]).toContain(prep.status);
    expect(prep.body.status).toBe('preparing');
    const offer = await req('POST', `/orders/${order.id}/partial-offer`, vTok, {
      items: [{ productId: product.id, quantity: 1 }],
    });
    expect(offer.status).toBe(400);
  }, 30000);

  it('partially-paid booking cancel refunds ONLY what was actually paid (the deposit)', async () => {
    const customer = await freshCustomer();
    const admin = await ownerToken();
    const resources = await req('GET', '/resources?type=hall', customer.token);
    expect(resources.status).toBe(200);
    const hall = mustRow(
      asRows(asRows(resources.body)).find(
        (x: ApiRow) => x.nameAr === 'قاعة ليالينا للأفراح',
      ),
    );
    expect(hall).toBeTruthy();
    const deposit = Number(hall.depositAmount);
    expect(deposit).toBeGreaterThan(0);
    const booking = await req('POST', '/bookings', customer.token, {
      resourceId: hall.id,
      date: '2027-02-15',
      startTime: '12:00',
      hoursCount: 1,
      paymentMethod: 'instapay',
    });
    expect([200, 201]).toContain(booking.status);
    const total = Number(booking.body.totalPrice);
    expect(total).toBeGreaterThan(deposit);
    // Pay the deposit only (stage 1 of the hall staged flow).
    const sub = await req(
      'POST',
      `/bookings/${booking.body.id}/receipt`,
      customer.token,
      {
        method: 'instapay',
        receiptNumber: receiptNo('RL-HALL'),
        amount: deposit,
      },
    );
    expect([200, 201]).toContain(sub.status);
    const conf = await req(
      'POST',
      `/bookings/${booking.body.id}/confirm-receipt`,
      admin,
    );
    expect([200, 201]).toContain(conf.status);
    expect(conf.body.paymentStatus).toBe('partially_paid');
    expect(Number(conf.body.paidAmount)).toBe(deposit);

    // Owner cancels (reason mandatory for staff): refund = deposit only.
    const cancel = await req(
      'POST',
      `/bookings/${booking.body.id}/cancel`,
      admin,
      { reason: 'القاعة اتقفلت للصيانة' },
    );
    expect([200, 201]).toContain(cancel.status);
    expect(cancel.body.refund).toBeTruthy();
    expect(Number(cancel.body.refund.amount)).toBe(deposit);
    expect(cancel.body.refund.status).toBe('approved');
    const mine = await refundsMine(customer.token);
    const rf = mustRow(
      mine.find((r: ApiRow) => r.bookingId === booking.body.id),
    );
    expect(rf).toBeTruthy();
    expect(Number(rf.amount)).toBe(deposit);
    expect(rf.orderDetail).toBeTruthy();
    expect(String(rf.orderDetail.number)).toBe(booking.body.bookingNumber);
    // سطر الحجز في التقرير: مدفوع = العربون المستلم، والمسترد = العربون، والصافي صفر.
    const rep = await financeReport(admin);
    const line = mustRow(reportLine(rep, booking.body.bookingNumber));
    expect(line).toBeTruthy();
    expect(Number(line.paid)).toBe(deposit);
    expect(Number(line.refunded)).toBe(deposit);
    expect(Number(line.netSales)).toBe(0);
  }, 30000);

  it('owner virtual filters: awaiting_vendor_payment / awaiting_customer_confirmation show the overdue refund', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const vTok = await vendorToken();
    const admin = await ownerToken();
    const order = await makePaidOrder(
      customer.token,
      vTok,
      vendor.id,
      product.id,
    );
    const cancel = await req('POST', `/orders/${order.id}/cancel`, vTok, {
      reason: 'مش متوفر',
    });
    const refundId = cancelRefundId(cancel.body);
    const reqNo = cancel.body.refund.requestNumber;

    // Approved with no proof → overdue (awaiting vendor payment).
    const overdue = await req(
      'GET',
      '/refunds?status=awaiting_vendor_payment',
      admin,
    );
    expect(overdue.status).toBe(200);
    const oList = Array.isArray(overdue.body)
      ? asRows(overdue.body)
      : (overdue.body.items ?? []);
    expect(asRows(oList).some((r: ApiRow) => r.requestNumber === reqNo)).toBe(
      true,
    );
    const notYet = await req(
      'GET',
      '/refunds?status=awaiting_customer_confirmation',
      admin,
    );
    expect(notYet.status).toBe(200);
    const nList = Array.isArray(notYet.body)
      ? asRows(notYet.body)
      : (notYet.body.items ?? []);
    expect(asRows(nList).some((r: ApiRow) => r.requestNumber === reqNo)).toBe(
      false,
    );

    // After the vendor submits proof → awaiting the customer.
    await req('POST', `/refunds/${refundId}/payout-proof`, vTok, {
      receiptNumber: receiptNo('RL-FILT'),
      payoutMethod: 'instapay',
    });
    const waiting = await req(
      'GET',
      '/refunds?status=awaiting_customer_confirmation',
      admin,
    );
    expect(waiting.status).toBe(200);
    const wList = Array.isArray(waiting.body)
      ? asRows(waiting.body)
      : (waiting.body.items ?? []);
    expect(asRows(wList).some((r: ApiRow) => r.requestNumber === reqNo)).toBe(
      true,
    );
    const noLongerOverdue = await req(
      'GET',
      '/refunds?status=awaiting_vendor_payment',
      admin,
    );
    const dList = Array.isArray(noLongerOverdue.body)
      ? asRows(noLongerOverdue.body)
      : (noLongerOverdue.body.items ?? []);
    expect(asRows(dList).some((r: ApiRow) => r.requestNumber === reqNo)).toBe(
      false,
    );

    // After the customer confirms → in neither queue.
    await req('POST', `/refunds/${refundId}/confirm-received`, customer.token);
    const done1 = await req(
      'GET',
      '/refunds?status=awaiting_vendor_payment',
      admin,
    );
    const d1 = Array.isArray(done1.body)
      ? asRows(done1.body)
      : (done1.body.items ?? []);
    expect(asRows(d1).some((r: ApiRow) => r.requestNumber === reqNo)).toBe(
      false,
    );
    const done2 = await req(
      'GET',
      '/refunds?status=awaiting_customer_confirmation',
      admin,
    );
    const d2 = Array.isArray(done2.body)
      ? asRows(done2.body)
      : (done2.body.items ?? []);
    expect(asRows(d2).some((r: ApiRow) => r.requestNumber === reqNo)).toBe(
      false,
    );
  }, 30000);

  it('negative return FIRST (2026-12-08): vendor cancel deducts the refund from sales (netSales −amount) and only then credits the wallet', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const vTok = await vendorToken();
    const admin = await ownerToken();
    const order = await makePaidOrder(
      customer.token,
      vTok,
      vendor.id,
      product.id,
    );
    const paidTotal = Number(order.total);

    // بعد الدفع وقبل الإلغاء: صافي مبيعات التاجر يشمل الطلب كاملًا.
    const before = await financeReport(admin);
    const beforeRow = mustRow(vendorRow(before, vendor.id));
    expect(beforeRow).toBeTruthy();
    const beforeNet = Number(beforeRow.netSales);
    const beforeTotalsNet = Number(before.totals?.netSales ?? 0);

    const cancel = await req('POST', `/orders/${order.id}/cancel`, vTok, {
      reason: 'مش متوفر',
    });
    expect([200, 201]).toContain(cancel.status);
    expect(cancel.body.status).toBe('cancelled');
    const refundId = cancelRefundId(cancel.body);

    // الإلغاء خصم من المبيعات أولًا (مرتجع سالب) ثم أضاف للمحفظة:
    // سطر الطلب يبقى مدفوعًا بالإجمالي المستلم فعلًا، والمسترد يُخصم
    // مرة واحدة — لا صفر + مسترد (خصم مضاعف) ولا محفظة بلا خصم.
    const after = await financeReport(admin);
    const afterRow = mustRow(vendorRow(after, vendor.id));
    expect(Number(afterRow.paid) - Number(beforeRow.paid)).toBe(0);
    expect(Number(afterRow.refunded) - Number(beforeRow.refunded)).toBe(
      paidTotal,
    );
    expect(Number(afterRow.netSales) - beforeNet).toBe(-paidTotal);
    expect(Number(after.totals?.netSales ?? 0) - beforeTotalsNet).toBe(
      -paidTotal,
    );
    const line = mustRow(reportLine(after, order.orderNumber));
    expect(line).toBeTruthy();
    expect(Number(line.paid)).toBe(paidTotal);
    expect(Number(line.refunded)).toBe(paidTotal);
    expect(Number(line.netSales)).toBe(0);
    // والتاجر نفسه يرى المرتجع السالب في تقريره.
    const vAfter = await financeReport(vTok);
    const vRow = mustRow(vendorRow(vAfter, vendor.id));
    expect(vRow).toBeTruthy();
    expect(Number(vRow.netSales)).toBe(Number(afterRow.netSales));
    // والمحفظة نزل فيها المبلغ (بعد الخصم من المبيعات).
    expect(walletBalanceFor(await walletMine(customer.token), vendor.id)).toBe(
      paidTotal,
    );
    const wallet = await walletMine(customer.token);
    expect(
      (wallet.entries || []).some(
        (e: ApiRow) =>
          e.refundRequestId === refundId &&
          e.kind === 'refund_credit' &&
          Number(e.amount) === paidTotal,
      ),
    ).toBe(true);
  }, 30000);

  it('notifications (rule 2026-12-08): cancel → customer + vendor + owner; proof → customer; dispute → owner + both parties; confirm → vendor; partial → customer at every step', async () => {
    const { vendor, product, product2 } = await seededRestaurant();
    const customer = await freshCustomer();
    const vTok = await vendorToken();
    const admin = await ownerToken();
    const order = await makePaidOrder(
      customer.token,
      vTok,
      vendor.id,
      product.id,
    );

    // الإلغاء من التاجر نفسه: العميل + التاجر (حتى وهو المُلغي) + المالك.
    const cancel = await req('POST', `/orders/${order.id}/cancel`, vTok, {
      reason: 'مش متوفر',
    });
    expect([200, 201]).toContain(cancel.status);
    const refundId = cancelRefundId(cancel.body);
    expect(
      findNote(
        await bell(customer.token),
        'orderId',
        order.id,
        'تم إلغاء الطلب',
      ),
    ).toBeTruthy();
    expect(
      findNote(await bell(vTok), 'orderId', order.id, 'تم إلغاء طلب'),
    ).toBeTruthy();
    expect(
      findNote(await bell(admin), 'orderId', order.id, 'تم إلغاء طلب'),
    ).toBeTruthy();
    expect(
      findNote(
        await bell(vTok),
        'refundRequestId',
        refundId,
        'طلب استرداد جديد',
      ),
    ).toBeTruthy();

    // إثبات دفع التاجر ينبّه العميل.
    const proof = await req('POST', `/refunds/${refundId}/payout-proof`, vTok, {
      receiptNumber: receiptNo('RL-NOTIF'),
      payoutMethod: 'instapay',
    });
    expect([200, 201]).toContain(proof.status);
    expect(
      findNote(
        await bell(customer.token),
        'refundRequestId',
        refundId,
        'التاجر أرفق إثبات تحويل الاسترداد',
      ),
    ).toBeTruthy();

    // النزاع ينبّه المالك والطرفين.
    const dispute = await req(
      'POST',
      `/refunds/${refundId}/dispute-not-received`,
      customer.token,
      { reason: 'مفيش فلوس وصلت' },
    );
    expect([200, 201]).toContain(dispute.status);
    expect(
      findNote(
        await bell(customer.token),
        'refundRequestId',
        refundId,
        'تم فتح نزاع على الاسترداد',
      ),
    ).toBeTruthy();
    expect(
      findNote(
        await bell(vTok),
        'refundRequestId',
        refundId,
        'نزاع على استرداد من نشاطك',
      ),
    ).toBeTruthy();
    expect(
      findNote(
        await bell(admin),
        'refundRequestId',
        refundId,
        'نزاع جديد على استرداد',
      ),
    ).toBeTruthy();

    // الحسم لصالح العميل ينبّه الطرفين؛ ثم إثبات جديد + تأكيد ينبّه التاجر.
    // (disputeTicketId من عرض المالك — عرض العميل لا يحمله، allowlist.)
    expect(dispute.body.disputeTicketId ?? null).toBeNull();
    const disputeTicketId = (await refundAs(admin, refundId)).disputeTicketId;
    expect(disputeTicketId).toBeTruthy();
    const upheld = await req(
      'POST',
      `/refunds/disputes/${disputeTicketId}/resolve`,
      admin,
      { upheld: true, note: 'الإيصال غير مقنع' },
    );
    expect([200, 201]).toContain(upheld.status);
    expect(
      findNote(
        await bell(customer.token),
        'refundRequestId',
        refundId,
        'النزاع اتحسم لصالحك',
      ),
    ).toBeTruthy();
    expect(
      findNote(
        await bell(vTok),
        'refundRequestId',
        refundId,
        'نزاع الاسترداد اتحسم لصالح العميل',
      ),
    ).toBeTruthy();
    await req('POST', `/refunds/${refundId}/payout-proof`, vTok, {
      receiptNumber: receiptNo('RL-NOTIF2'),
      payoutMethod: 'instapay',
    });
    const confirm = await req(
      'POST',
      `/refunds/${refundId}/confirm-received`,
      customer.token,
    );
    expect(confirm.body.status).toBe('settled_customer');
    expect(
      findNote(
        await bell(customer.token),
        'refundRequestId',
        refundId,
        'تمت تسوية الاسترداد',
      ),
    ).toBeTruthy();
    expect(
      findNote(
        await bell(vTok),
        'refundRequestId',
        refundId,
        'العميل أكّد استلام الاسترداد',
      ),
    ).toBeTruthy();

    // التوفير الجزئي ينبّه العميل في كل خطوة (والقبول ينبّه التاجر).
    const order2 = await makeOrder(
      customer.token,
      vendor.id,
      [
        { productId: product.id, quantity: 1 },
        { productId: product2.id, quantity: 1 },
      ],
      'instapay',
    );
    const sub = await req(
      'POST',
      `/orders/${order2.id}/receipt`,
      customer.token,
      {
        method: 'instapay',
        receiptNumber: receiptNo('RL-NOTIF3'),
        amount: Number(order2.onlinePayableTotal),
      },
    );
    expect([200, 201]).toContain(sub.status);
    const conf = await req(
      'POST',
      `/orders/${order2.id}/confirm-receipt`,
      vTok,
    );
    expect(conf.body.paymentStatus).toBe('paid');
    const offer = await req(
      'POST',
      `/orders/${order2.id}/partial-offer`,
      vTok,
      {
        items: [{ productId: product2.id, quantity: 1 }],
        note: 'الصنف ده خلص',
      },
    );
    expect([200, 201]).toContain(offer.status);
    expect(
      findNote(
        await bell(customer.token),
        'orderId',
        order2.id,
        'أصناف غير متوفرة في طلبك',
      ),
    ).toBeTruthy();
    const accept = await req(
      'POST',
      `/partial-offers/${offer.body.id}/respond`,
      customer.token,
      { accept: true },
    );
    expect([200, 201]).toContain(accept.status);
    expect(
      findNote(
        await bell(customer.token),
        'orderId',
        order2.id,
        'تم قبول العرض الجزئي',
      ),
    ).toBeTruthy();
    expect(
      findNote(
        await bell(vTok),
        'orderId',
        order2.id,
        'العميل قبل العرض الجزئي',
      ),
    ).toBeTruthy();
  }, 60000);
});
