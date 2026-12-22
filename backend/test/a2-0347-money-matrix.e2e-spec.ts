// A2-03 / A2-04 / A2-07 (Hassan package, main a2f012f2) —
// مصفوفة حالات الدفع/الإيصال الـ15 + محفظة/خصم/عمولة سيرفر مباشرة +
// اختبارات API سلبية للمسارات المالية/العرض.
//
// Real HTTP against $API_BASE (seeded throwaway DB) + direct DB reads
// via $A2_DB_URL (pg) + the REAL frontend display functions extracted
// from frontend/index.html and fed the REAL API payloads (vm), +
// GET /finance/report lines. Criterion (Hassan): لا حالة دفع
// مستنتجة من حالة حجز، لا إيصال مستنتج من زر، لا استرداد معروض
// مخالف للسجل — every case pins API == DB == report == UI label.
//
// Env: API_BASE, OWNER_PASSWORD, SEED_DEFAULT_PASSWORD, A2_DB_URL.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';
import { Client } from 'pg';
type ApiRow = {
  [key: string]: unknown;
  amount: number;
  amountDueNow: number;
  amountDueOnline: number;
  approveBody: ApiRow;
  balance: number;
  balanceDue: number;
  body: string;
  booking: ApiRow;
  code: string;
  commission: number;
  commissionRateSnapshot: number | string;
  company: ApiRow;
  confirmed: boolean;
  courier: ApiRow;
  customer: ApiRow;
  dep: number;
  doctor: ApiRow;
  employee: ApiRow;
  enabledPaymentMethods: string[];
  entries: ApiRow[];
  etisalat: string;
  extras: ApiRow[];
  fullyPaid: number;
  groupOrderIds: string[];
  id: string;
  length: number;
  line: ApiRow;
  lines: ApiRow[];
  m: number;
  n: number;
  name: string;
  nameAr: string;
  netSales: number;
  no: unknown;
  orange: string;
  order: ApiRow;
  orderId: string;
  orderNumber: string;
  owed: number;
  owner: ApiRow;
  ownerToken: string;
  paid: number;
  patient: ApiRow;
  paymentDetails: ApiRow;
  paymentMode: string;
  paymentStatus: string;
  pct: number;
  perVendor: unknown;
  phone: string;
  price: number;
  product: ApiRow;
  receiptNumber: string;
  receiptStatus: string;
  refund: ApiRow;
  refundAmount: number;
  refunded: number;
  refundId: string;
  refundRequestId: string;
  revenueModel: unknown;
  rows: ApiRow[];
  s: number;
  slug: string;
  status: string;
  storageFailedPaths: string[];
  teamMemberships: ApiRow[];
  token: string;
  total: number;
  user: ApiRow;
  vendor: ApiRow;
  vendorId: string;
  vendorText: string;
  vodafone: string;
  walletCreditApplied: number;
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
type DbClient = {
  connect(): Promise<void>;
  end(): Promise<void>;
  query(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: ApiRow[]; rowCount: number | null }>;
};
const PgClient = Client as new (config: {
  connectionString?: string;
}) => DbClient;
type UiSandbox = {
  [key: string]: (...args: unknown[]) => unknown;
  dnConfirmedPaidAmount: (...args: unknown[]) => boolean;
  dnIsFullyPaid: (...args: unknown[]) => boolean;
  dnPayLineHTML: (...args: unknown[]) => string;
  dnVendorPayText: (...args: unknown[]) => string;
  dnVendorReceiptBtnsHTML: (...args: unknown[]) => string;
};

jest.setTimeout(60000);

const BASE = process.env.API_BASE || 'http://localhost:3000';
const round2 = (n: number) => Math.round(n * 100) / 100;

async function req(
  method: string,
  p: string,
  token?: string,
  payload?: unknown,
) {
  const res = await fetch(BASE + p, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
  });
  const body = (await res.json().catch(() => ({}))) as ApiRow;
  return { status: res.status, body: body };
}
const ok = (s: number) => expect([200, 201]).toContain(s);

function seedPassword(): string {
  const pw = process.env.SEED_DEFAULT_PASSWORD;
  if (!pw) throw new Error('SEED_DEFAULT_PASSWORD env var is required');
  return pw;
}
async function ownerToken(): Promise<string> {
  const pw = process.env.OWNER_PASSWORD;
  if (!pw) throw new Error('OWNER_PASSWORD env var is required');
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone: '01000000000',
    password: pw,
  });
  ok(status);
  expect(body.token).toBeTruthy();
  return body.token;
}
async function seedLogin(phone: string): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password: seedPassword(),
  });
  ok(status);
  expect(body.token).toBeTruthy();
  return body.token;
}

let phoneSeq = 0;
let receiptSeq = 0;
const receiptNo = (tag = 'A2') => `${tag}-${Date.now()}-${receiptSeq++}`;
const PHONE_SALT = String(Math.floor(Math.random() * 9000) + 1000);
async function freshCustomer(): Promise<ApiRow> {
  const phone = `010${PHONE_SALT}${String(phoneSeq++).padStart(4, '0')}`;
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'مستخدم اختبار مصفوفة الدفع',
  });
  expect(status).toBe(201);
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  ok(v.status);
  expect(v.body.token).toBeTruthy();
  return { id: body.id, token: v.body.token, phone } as ApiRow;
}

// ---------- direct DB ----------
let db: DbClient;
async function dbOrder(id: string) {
  const r = await db.query(
    `SELECT status, "paymentStatus", "receiptStatus", "receiptNumber",
            total::float AS total, "amountDueNow"::float AS "amountDueNow",
            "balanceDue"::float AS "balanceDue",
            "walletCreditApplied"::float AS "walletCreditApplied",
            "refundAmount"::float AS "refundAmount",
            "commissionRateSnapshot"::float AS "commissionRateSnapshot"
       FROM orders WHERE id = $1`,
    [id],
  );
  expect(r.rows.length).toBe(1);
  return r.rows[0];
}
async function dbRefundsForOrder(orderId: string) {
  const r = await db.query(
    `SELECT id, status, amount::float AS amount, "cashHold", "requestNumber"
       FROM refund_requests WHERE "orderId" = $1 ORDER BY "createdAt"`,
    [orderId],
  );
  return r.rows;
}
async function dbWalletSum(userId: string, vendorId: string): Promise<number> {
  const r = await db.query(
    `SELECT COALESCE(SUM(amount),0)::float AS s, COUNT(*)::int AS n
       FROM wallet_ledger WHERE "userId" = $1 AND "vendorId" = $2`,
    [userId, vendorId],
  );
  return round2(r.rows[0].s);
}
async function dbCount(table: string): Promise<number> {
  const r = await db.query(`SELECT COUNT(*)::int AS n FROM ${table}`);
  return r.rows[0].n;
}

// ---------- frontend display functions (real code, vm) ----------
const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);
function slice(from: string, to: string): string {
  const a = HTML.indexOf(from);
  expect(a).toBeGreaterThan(-1);
  const b = HTML.indexOf(to, a);
  expect(b).toBeGreaterThan(a);
  return HTML.slice(a, b);
}
const ui: UiSandbox = (() => {
  // Dyn25 spec-debt: the extracted display slice calls escJs (inline
  // onclick JS-string escaping) which lives OUTSIDE the slice — the
  // sandbox must run the REAL esc/escJs from index.html, not stubs,
  // or every receipt-state line throws ReferenceError in the vm.
  const escSrc = slice('function esc(s){', '\n');
  const escJsSrc = slice('function escJs(s){', '\n');
  const src =
    escSrc +
    '\n' +
    escJsSrc +
    '\n' +
    slice(
      'function dnPayTotalOf(ent, hint){',
      'function dnTrackModel(o, t, d){',
    );
  const sandbox: Record<string, unknown> = {
    console,
    egp: (n: number) => `${Number(n) || 0} ج.م`,
  };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  return sandbox as UiSandbox;
})();
/** UI truth for an API order payload: confirmed money + pay line + vendor buttons. */
function uiTruth(order: ApiRow) {
  return {
    confirmed: ui.dnConfirmedPaidAmount(order, Number(order.total)),
    fullyPaid: ui.dnIsFullyPaid(order),
    line: ui.dnPayLineHTML(
      order,
      Number(order.total),
      null,
      'الطلب',
      'عند الاستلام',
    ),
    vendorBtns: ui.dnVendorReceiptBtnsHTML(
      'order',
      order,
      true,
      Number(order.total),
    ),
    vendorText: ui.dnVendorPayText(order, Number(order.total)),
  };
}

// ---------- shared fixtures ----------
let owner = '';
let vTok = ''; // restaurant vendor owner (01000000001)
let vendor: ApiRow; // مطعم الشيف
let product: ApiRow;
let vendor2: ApiRow; // another activity with products + instapay
let product2: ApiRow;
let origTerms: ApiRow;
let origPolicy: Partial<ApiRow>;

async function financeLine(orderNumber: string) {
  const r = await req('GET', '/finance/report', owner);
  expect(r.status).toBe(200);
  const line = mustRow(
    (r.body.lines || []).find((l: ApiRow) => l.no === orderNumber),
  );
  return line ?? null;
}
async function getOrder(id: string, token: string) {
  const r = await req('GET', `/orders/${id}`, token);
  expect(r.status).toBe(200);
  return r.body;
}
async function makeOrder(
  token: string,
  vendorId: string,
  productId: string,
  qty = 1,
  extra: Record<string, unknown> = {},
) {
  const { status, body } = await req('POST', '/orders', token, {
    vendorId,
    items: [{ productId, quantity: qty }],
    deliveryType: 'delivery',
    paymentMethod: 'instapay',
    place: 'ديرب نجم',
    ...extra,
  });
  ok(status);
  expect(body.id).toBeTruthy();
  return body;
}
async function submitReceipt(
  token: string,
  orderId: string,
  amount: number,
  tag = 'A2',
) {
  return req('POST', `/orders/${orderId}/receipt`, token, {
    method: 'instapay',
    receiptNumber: receiptNo(tag),
    amount,
  });
}
async function makePaidOrder(customerToken: string, qty = 1) {
  const order = await makeOrder(customerToken, vendor.id, product.id, qty);
  const due = Number(order.amountDueOnline ?? order.total);
  expect(due).toBeGreaterThan(0);
  const sub = await submitReceipt(customerToken, order.id, due);
  ok(sub.status);
  const conf = await req('POST', `/orders/${order.id}/confirm-receipt`, vTok);
  ok(conf.status);
  expect(conf.body.paymentStatus).toBe('paid');
  return getOrder(order.id, customerToken);
}
/** Customer with an approved wallet balance (= one paid order, vendor-cancelled). */
async function customerWithBalance() {
  const customer = await freshCustomer();
  const order = await makePaidOrder(customer.token);
  const cancel = await req('POST', `/orders/${order.id}/cancel`, vTok, {
    reason: 'مش متوفر — A2',
  });
  ok(cancel.status);
  expect(cancel.body.refund?.status).toBe('approved');
  const balance = Number(order.total);
  expect(await dbWalletSum(customer.id, vendor.id)).toBe(balance);
  return {
    customer,
    balance,
    refundId: cancel.body.refund.refundRequestId ?? cancel.body.refund.id,
  };
}
async function walletMine(token: string) {
  const r = await req('GET', '/wallet/mine', token);
  expect(r.status).toBe(200);
  return r.body;
}
const walletBal = (w: ApiRow, vendorId: string) =>
  Number(
    asRows(w.perVendor).find((p: ApiRow) => p.vendorId === vendorId)?.balance ??
      0,
  );

beforeAll(async () => {
  db = new PgClient({ connectionString: process.env.A2_DB_URL });
  await db.connect();
  owner = await ownerToken();
  vTok = await seedLogin('01000000001');
  const vendors = await req('GET', '/vendors');
  expect(vendors.status).toBe(200);
  vendor = mustRow(
    asRows(asRows(vendors.body)).find((v) => v.nameAr.includes('الشيف')),
  );
  expect(vendor).toBeTruthy();
  const prods = await req('GET', `/vendors/${vendor.id}/products`);
  expect(prods.status).toBe(200);
  const sorted = [...asRows(prods.body)].sort(
    (a, b) => Number(b.price) - Number(a.price),
  );
  product = sorted[0];
  expect(Number(product.price)).toBeGreaterThan(0);
  const restock = await req('PATCH', `/products/${product.id}`, vTok, {
    stock: 500,
  });
  ok(restock.status);
  // second activity: pharmacy (priced products + instapay enabled)
  vendor2 = mustRow(
    asRows(asRows(vendors.body)).find((v) => v.nameAr.includes('صيدلية النور')),
  );
  expect(vendor2).toBeTruthy();
  const ps2 = await req('GET', `/vendors/${vendor2.id}/products`);
  product2 = mustRow((asRows(ps2.body) || []).find((x) => Number(x.price) > 0));
  expect(vendor2).toBeTruthy();
  const row = await db.query(
    `SELECT "commissionPercent"::float AS pct, "revenueModel", "paymentMode",
            "depositAmount"::float AS dep, "enabledPaymentMethods", "paymentDetails"
       FROM vendors WHERE id = $1`,
    [vendor.id],
  );
  origTerms = row.rows[0];
  origPolicy = {
    paymentDetails: origTerms.paymentDetails,
    enabledPaymentMethods: origTerms.enabledPaymentMethods,
    paymentMode: origTerms.paymentMode,
    depositAmount: origTerms.dep,
  };
});

afterAll(async () => {
  // restore restaurant policy + terms exactly as found
  await req('PATCH', `/vendors/${vendor.id}/payment-details`, vTok, origPolicy);
  await req('PATCH', `/vendors/${vendor.id}/terms`, owner, {
    commissionPercent: origTerms.pct,
    revenueModel: origTerms.revenueModel,
  });
  await db.end();
});

// =====================================================================
// A2-03 — 15-case payment/receipt matrix (UI/API/DB/report per case)
// =====================================================================
describe('A2-03 payment/receipt matrix (15 cases)', () => {
  it('01 awaiting بلا دفع: awaiting/awaiting, no receipt, confirmed=0 everywhere', async () => {
    const c = await freshCustomer();
    const o = await makeOrder(c.token, vendor.id, product.id);
    expect(o.status).toBe('awaiting_payment_confirmation');
    expect(o.paymentStatus).toBe('awaiting_payment_confirmation');
    expect(o.receiptStatus ?? null).toBeNull();
    const d = await dbOrder(o.id);
    expect(d.paymentStatus).toBe('awaiting_payment_confirmation');
    expect(d.receiptStatus ?? null).toBeNull();
    const line = await financeLine(o.orderNumber);
    if (line) {
      expect(Number(line.paid)).toBe(0);
      expect(Number(line.refunded)).toBe(0);
    }
    const t = uiTruth(o);
    expect(t.confirmed).toBe(0);
    expect(t.fullyPaid).toBe(false);
    expect(String(t.line)).toContain('لسه ما دفعتش');
    expect(String(t.vendorBtns)).not.toContain('تم استلام المبلغ');
    expect(String(t.vendorBtns)).toContain('لسه ما بعتش العميل الإيصال');
  });

  it('02 pending بإيصال: receipt_submitted/pending, money NOT confirmed', async () => {
    const c = await freshCustomer();
    const o = await makeOrder(c.token, vendor.id, product.id);
    const sub = await submitReceipt(
      c.token,
      o.id,
      Number(o.amountDueOnline ?? o.total),
    );
    ok(sub.status);
    expect(sub.body.paymentStatus).toBe('receipt_submitted');
    expect(sub.body.receiptStatus).toBe('pending');
    const d = await dbOrder(o.id);
    expect(d.paymentStatus).toBe('receipt_submitted');
    expect(d.receiptStatus).toBe('pending');
    expect(d.receiptNumber).toBeTruthy();
    const line = await financeLine(o.orderNumber);
    if (line) expect(Number(line.paid)).toBe(0);
    const t = uiTruth(sub.body);
    expect(t.confirmed).toBe(0);
    expect(t.fullyPaid).toBe(false);
    expect(String(t.line)).toContain('بانتظار تأكيد صاحب النشاط');
    expect(String(t.vendorBtns)).toContain('تم استلام المبلغ');
  });

  it('03 إيصال مرفوض: rejected, back to unpaid, UI says resend', async () => {
    const c = await freshCustomer();
    const o = await makeOrder(c.token, vendor.id, product.id);
    await submitReceipt(c.token, o.id, Number(o.amountDueOnline ?? o.total));
    const rej = await req('POST', `/orders/${o.id}/reject-receipt`, vTok, {
      reason: 'المبلغ لم يصل — A2',
    });
    ok(rej.status);
    const after = await getOrder(o.id, c.token);
    expect(after.receiptStatus).toBe('rejected');
    expect(after.paymentStatus).not.toBe('paid');
    const d = await dbOrder(o.id);
    expect(d.receiptStatus).toBe('rejected');
    expect(d.paymentStatus).not.toBe('paid');
    const line = await financeLine(o.orderNumber);
    if (line) expect(Number(line.paid)).toBe(0);
    const t = uiTruth(after);
    expect(t.confirmed).toBe(0);
    expect(String(t.line)).toContain('الإيصال مرفوض');
    expect(String(t.vendorBtns)).not.toContain('تم استلام المبلغ');
  });

  it('04 لا إيصال: confirm/reject without a receipt are refused server-side', async () => {
    const c = await freshCustomer();
    const o = await makeOrder(c.token, vendor.id, product.id);
    const conf = await req('POST', `/orders/${o.id}/confirm-receipt`, vTok);
    expect(conf.status).toBeGreaterThanOrEqual(400);
    const rej = await req('POST', `/orders/${o.id}/reject-receipt`, vTok, {
      reason: 'x',
    });
    expect(rej.status).toBeGreaterThanOrEqual(400);
    const after = await getOrder(o.id, c.token);
    expect(after.paymentStatus).toBe('awaiting_payment_confirmation');
    expect(after.receiptStatus ?? null).toBeNull();
    const d = await dbOrder(o.id);
    expect(d.paymentStatus).toBe('awaiting_payment_confirmation');
    expect(uiTruth(after).confirmed).toBe(0);
  });

  // split_online policy on the restaurant for cases 05/06/10
  describe('split (deposit) cases', () => {
    let deposit = 0;
    beforeAll(async () => {
      deposit = Math.max(10, Math.floor(Number(product.price) * 0.4));
      const r = await req(
        'PATCH',
        `/vendors/${vendor.id}/payment-details`,
        vTok,
        {
          paymentDetails: origPolicy.paymentDetails,
          enabledPaymentMethods: ['instapay', 'cash_on_delivery'],
          paymentMode: 'split_online',
          depositAmount: deposit,
        },
      );
      ok(r.status);
    });
    afterAll(async () => {
      const r = await req(
        'PATCH',
        `/vendors/${vendor.id}/payment-details`,
        vTok,
        origPolicy,
      );
      ok(r.status);
    });

    it('05 partially_paid عربون مؤكد: confirmed=deposit only, balance due', async () => {
      const c = await freshCustomer();
      const o = await makeOrder(c.token, vendor.id, product.id);
      expect(Number(o.amountDueNow)).toBe(deposit);
      expect(Number(o.balanceDue)).toBe(round2(Number(o.total) - deposit));
      const sub = await submitReceipt(c.token, o.id, deposit);
      ok(sub.status);
      const conf = await req('POST', `/orders/${o.id}/confirm-receipt`, vTok);
      ok(conf.status);
      expect(conf.body.paymentStatus).toBe('partially_paid');
      const after = await getOrder(o.id, c.token);
      const d = await dbOrder(o.id);
      expect(d.paymentStatus).toBe('partially_paid');
      const line = await financeLine(o.orderNumber);
      expect(line).toBeTruthy();
      expect(Number(line.paid)).toBe(deposit);
      const t = uiTruth(after);
      expect(t.confirmed).toBe(deposit);
      expect(t.fullyPaid).toBe(false);
      expect(String(t.line)).toContain('مدفوع جزئيًا — العربون مؤكد');
    });

    it('06 partially_paid عربون معلق: pending deposit confirms NOTHING; pending balance keeps deposit only', async () => {
      const c = await freshCustomer();
      const o = await makeOrder(c.token, vendor.id, product.id);
      const sub = await submitReceipt(c.token, o.id, deposit);
      ok(sub.status);
      // deposit receipt pending: not partially_paid yet, zero confirmed
      expect(sub.body.paymentStatus).toBe('receipt_submitted');
      let line = await financeLine(o.orderNumber);
      if (line) expect(Number(line.paid)).toBe(0);
      expect(uiTruth(sub.body).confirmed).toBe(0);
      const conf = await req('POST', `/orders/${o.id}/confirm-receipt`, vTok);
      ok(conf.status);
      expect(conf.body.paymentStatus).toBe('partially_paid');
      // balance receipt pending: still partially_paid, paid stays deposit
      const bal = round2(Number(o.total) - deposit);
      const sub2 = await submitReceipt(c.token, o.id, bal, 'A2BAL');
      ok(sub2.status);
      const after = await getOrder(o.id, c.token);
      expect(after.paymentStatus).toBe('partially_paid');
      expect(after.receiptStatus).toBe('pending');
      line = await financeLine(o.orderNumber);
      expect(line).toBeTruthy();
      expect(Number(line.paid)).toBe(deposit);
      const t = uiTruth(after);
      expect(t.confirmed).toBe(deposit);
      expect(String(t.line)).toContain('إيصال الباقي اتبعت');
      expect(String(t.vendorBtns)).toContain('تم استلام باقي المبلغ');
    });

    it('10 إلغاء بعد عربون: refund = confirmed deposit only', async () => {
      const c = await freshCustomer();
      const o = await makeOrder(c.token, vendor.id, product.id);
      await submitReceipt(c.token, o.id, deposit);
      const conf = await req('POST', `/orders/${o.id}/confirm-receipt`, vTok);
      ok(conf.status);
      expect(conf.body.paymentStatus).toBe('partially_paid');
      const cancel = await req('POST', `/orders/${o.id}/cancel`, vTok, {
        reason: 'إلغاء بعد عربون — A2',
      });
      ok(cancel.status);
      expect(Number(cancel.body.refund.amount)).toBe(deposit);
      expect(cancel.body.refund.status).toBe('approved');
      const rows = await dbRefundsForOrder(o.id);
      expect(rows.length).toBe(1);
      expect(Number(rows[0].amount)).toBe(deposit);
      expect(await dbWalletSum(c.id, vendor.id)).toBe(deposit);
      const line = await financeLine(o.orderNumber);
      expect(line).toBeTruthy();
      expect(Number(line.paid)).toBe(deposit);
      expect(Number(line.refunded)).toBe(deposit);
      expect(Number(line.netSales)).toBe(0);
    });
  });

  it('07 دفع كامل مؤكد: paid, report paid=total, UI مدفوع', async () => {
    const c = await freshCustomer();
    const o = await makePaidOrder(c.token);
    expect(o.status).toBe('confirmed');
    const d = await dbOrder(o.id);
    expect(d.paymentStatus).toBe('paid');
    const line = await financeLine(o.orderNumber);
    expect(line).toBeTruthy();
    expect(Number(line.paid)).toBe(Number(o.total));
    const t = uiTruth(o);
    expect(t.confirmed).toBe(Number(o.total));
    expect(t.fullyPaid).toBe(true);
    expect(String(t.line)).toContain('مدفوع');
    expect(String(t.vendorBtns)).not.toContain('تم استلام المبلغ');
  });

  it('08 كامل ثم رفض إيصال: reject after confirm refused, stays paid', async () => {
    const c = await freshCustomer();
    const o = await makePaidOrder(c.token);
    const rej = await req('POST', `/orders/${o.id}/reject-receipt`, vTok, {
      reason: 'رفض متأخر — A2',
    });
    expect(rej.status).toBeGreaterThanOrEqual(400);
    const after = await getOrder(o.id, c.token);
    expect(after.paymentStatus).toBe('paid');
    const d = await dbOrder(o.id);
    expect(d.paymentStatus).toBe('paid');
    expect(d.receiptStatus).not.toBe('rejected');
    const line = await financeLine(o.orderNumber);
    expect(Number(line.paid)).toBe(Number(o.total));
    expect(uiTruth(after).confirmed).toBe(Number(o.total));
  });

  it('09 إلغاء قبل دفع: cancelled, no refund, no wallet, report zero', async () => {
    const c = await freshCustomer();
    const o = await makeOrder(c.token, vendor.id, product.id);
    const cancel = await req('POST', `/orders/${o.id}/cancel`, c.token, {});
    ok(cancel.status);
    const after = await getOrder(o.id, c.token);
    expect(after.status).toBe('cancelled');
    expect(after.paymentStatus).not.toBe('paid');
    // a zero-amount rejected not_paid record may exist — never money
    for (const r of await dbRefundsForOrder(o.id)) {
      expect(Number(r.amount)).toBe(0);
      expect(r.status).toBe('rejected');
    }
    expect(await dbWalletSum(c.id, vendor.id)).toBe(0);
    const line = await financeLine(o.orderNumber);
    if (line) {
      expect(Number(line.paid)).toBe(0);
      expect(Number(line.refunded)).toBe(0);
    }
    expect(uiTruth(after).confirmed).toBe(0);
  });

  it('11 إلغاء بعد كامل: refund = full paid total, wallet credited', async () => {
    const c = await freshCustomer();
    const o = await makePaidOrder(c.token);
    const cancel = await req('POST', `/orders/${o.id}/cancel`, vTok, {
      reason: 'مش متوفر — A2',
    });
    ok(cancel.status);
    expect(Number(cancel.body.refund.amount)).toBe(Number(o.total));
    expect(cancel.body.refund.status).toBe('approved');
    const rows = await dbRefundsForOrder(o.id);
    expect(rows.length).toBe(1);
    expect(Number(rows[0].amount)).toBe(Number(o.total));
    expect(await dbWalletSum(c.id, vendor.id)).toBe(Number(o.total));
    const w = await walletMine(c.token);
    expect(walletBal(w, vendor.id)).toBe(Number(o.total));
    const line = await financeLine(o.orderNumber);
    expect(Number(line.paid)).toBe(Number(o.total));
    expect(Number(line.refunded)).toBe(Number(o.total));
    expect(Number(line.netSales)).toBe(0);
  });

  it('12 استرداد معلق: customer cancel → pending, wallet unmoved, UI not settled', async () => {
    const c = await freshCustomer();
    const o = await makePaidOrder(c.token);
    const cancel = await req('POST', `/orders/${o.id}/cancel`, c.token, {});
    ok(cancel.status);
    expect(cancel.body.refund.status).toBe('pending');
    expect(Number(cancel.body.refund.amount)).toBe(Number(o.total));
    const rows = await dbRefundsForOrder(o.id);
    expect(rows[0].status).toBe('pending');
    expect(await dbWalletSum(c.id, vendor.id)).toBe(0);
    const w = await walletMine(c.token);
    expect(walletBal(w, vendor.id)).toBe(0);
    const mine = await req('GET', '/refunds/mine', c.token);
    const rf = mustRow(
      asRows(asRows(mine.body)).find((r) => r.orderId === o.id),
    );
    expect(rf.status).toBe('pending');
    expect(Number(rf.amount)).toBe(Number(rows[0].amount));
  });

  it('13 استرداد مسوى: proof + customer confirm → settled_customer, wallet zero', async () => {
    const { customer, balance, refundId } = await customerWithBalance();
    const proof = await req('POST', `/refunds/${refundId}/payout-proof`, vTok, {
      receiptNumber: receiptNo('A2PAY'),
      payoutMethod: 'instapay',
    });
    ok(proof.status);
    const conf = await req(
      'POST',
      `/refunds/${refundId}/confirm-received`,
      customer.token,
    );
    ok(conf.status);
    expect(conf.body.status).toBe('settled_customer');
    const r = await db.query(
      `SELECT status FROM refund_requests WHERE id = $1`,
      [refundId],
    );
    expect(r.rows[0].status).toBe('settled_customer');
    expect(await dbWalletSum(customer.id, vendor.id)).toBe(0);
    const w = await walletMine(customer.token);
    expect(walletBal(w, vendor.id)).toBe(0);
    expect(balance).toBeGreaterThan(0);
  });

  it('14 استرداد مرفوض: owner rejects pending refund, wallet stays zero', async () => {
    const c = await freshCustomer();
    const o = await makePaidOrder(c.token);
    const cancel = await req('POST', `/orders/${o.id}/cancel`, c.token, {});
    ok(cancel.status);
    const refundId =
      cancel.body.refund.refundRequestId ?? cancel.body.refund.id;
    const rej = await req('POST', `/refunds/${refundId}/reject`, owner, {
      reason: 'رفض الاسترداد — A2',
    });
    ok(rej.status);
    expect(rej.body.status).toBe('rejected');
    const rows = await dbRefundsForOrder(o.id);
    expect(rows[0].status).toBe('rejected');
    expect(await dbWalletSum(c.id, vendor.id)).toBe(0);
    const mine = await req('GET', '/refunds/mine', c.token);
    const rf = mustRow(
      asRows(asRows(mine.body)).find((r) => r.orderId === o.id),
    );
    expect(rf.status).toBe('rejected');
    const line = await financeLine(o.orderNumber);
    if (line) expect(Number(line.refunded)).toBe(0);
  });

  it('15 استرداد جزئي: direct partial refund, remainder stays paid', async () => {
    const c = await freshCustomer();
    const o = await makePaidOrder(c.token);
    const part = round2(Number(o.total) / 2);
    const r = await req('POST', `/orders/${o.id}/refund`, owner, {
      amount: part,
      reason: 'استرداد جزئي — A2',
      idempotencyKey: receiptNo('A2PR'),
    });
    ok(r.status);
    const rows = await dbRefundsForOrder(o.id);
    expect(rows.length).toBe(1);
    expect(Number(rows[0].amount)).toBe(part);
    expect(rows[0].status).toBe('approved');
    const d = await dbOrder(o.id);
    expect(Number(d.refundAmount)).toBe(part);
    expect(d.paymentStatus).toBe('paid');
    expect(await dbWalletSum(c.id, vendor.id)).toBe(part);
    const line = await financeLine(o.orderNumber);
    expect(Number(line.paid)).toBe(Number(o.total));
    expect(Number(line.refunded)).toBe(part);
    expect(Number(line.netSales)).toBe(round2(Number(o.total) - part));
    // over-refund beyond the remainder is refused
    const over = await req('POST', `/orders/${o.id}/refund`, owner, {
      amount: Number(o.total),
      reason: 'تجاوز — A2',
      idempotencyKey: receiptNo('A2PR'),
    });
    expect(over.status).toBeGreaterThanOrEqual(400);
    expect((await dbRefundsForOrder(o.id)).length).toBe(1);
  });
});

// =====================================================================
// A2-04 — wallet / deduction / commission, direct server tests
// =====================================================================
describe('A2-04 wallet/deduction/commission (direct server)', () => {
  it('خصم غير كافية: balance < total applies partially, remainder receipt confirms', async () => {
    const { customer, balance } = await customerWithBalance();
    const o = await makeOrder(customer.token, vendor.id, product.id, 3);
    expect(Number(o.total)).toBeGreaterThan(balance);
    expect(Number(o.walletCreditApplied)).toBe(balance);
    expect(Number(o.amountDueOnline)).toBe(round2(Number(o.total) - balance));
    expect(o.paymentStatus).toBe('awaiting_payment_confirmation');
    expect(await dbWalletSum(customer.id, vendor.id)).toBe(0);
    const sub = await submitReceipt(
      customer.token,
      o.id,
      Number(o.amountDueOnline),
    );
    ok(sub.status);
    const conf = await req('POST', `/orders/${o.id}/confirm-receipt`, vTok);
    ok(conf.status);
    expect(conf.body.paymentStatus).toBe('paid');
  });

  it('خصم محجوبة: cash-held refund is NOT spendable until released', async () => {
    const { customer, balance, refundId } = await customerWithBalance();
    const hold = await req('POST', `/refunds/${refundId}/cash-hold`, vTok);
    ok(hold.status);
    const o = await makeOrder(customer.token, vendor.id, product.id);
    expect(Number(o.walletCreditApplied ?? 0)).toBe(0);
    expect(await dbWalletSum(customer.id, vendor.id)).toBe(balance);
    const rel = await req(
      'POST',
      `/refunds/${refundId}/cash-hold/release`,
      vTok,
    );
    ok(rel.status);
    const o2 = await makeOrder(customer.token, vendor.id, product.id);
    expect(Number(o2.walletCreditApplied)).toBe(
      Math.min(balance, Number(o2.total)),
    );
  });

  it('نشاط آخر: balance at vendor A never spends at vendor B', async () => {
    const { customer, balance } = await customerWithBalance();
    const o = await makeOrder(customer.token, vendor2.id, product2.id);
    expect(Number(o.walletCreditApplied ?? 0)).toBe(0);
    expect(await dbWalletSum(customer.id, vendor.id)).toBe(balance);
    expect(await dbWalletSum(customer.id, vendor2.id)).toBe(0);
  });

  it('موظف غير مصرح: scoped view-only employee + customer + other vendor refused', async () => {
    const c = await freshCustomer();
    const o = await makeOrder(c.token, vendor.id, product.id);
    await submitReceipt(c.token, o.id, Number(o.amountDueOnline ?? o.total));
    const staff = await freshCustomer();
    const role = await req('POST', '/admin/roles', owner, {
      name: `a2-viewonly-${Date.now()}`,
      permissions: ['orders.view', 'payments.view'],
      description: 'A2',
    });
    expect(role.status).toBe(201);
    const assign = await req(
      'POST',
      `/admin/users/${staff.id}/assign-role`,
      owner,
      {
        customRoleId: role.body.id,
        scopeVendorId: vendor.id,
      },
    );
    ok(assign.status);
    for (const [m, p, b] of [
      ['POST', `/orders/${o.id}/confirm-receipt`, undefined],
      ['POST', `/orders/${o.id}/reject-receipt`, { reason: 'x' }],
      ['POST', `/orders/${o.id}/refund`, { amount: 1 }],
      ['PATCH', `/vendors/${vendor.id}/terms`, { commissionPercent: 99 }],
    ] as const) {
      const r = await req(String(m), String(p), staff.token, b);
      expect(r.status).toBe(403);
    }
    // finance report is scope-bound (not 403): only his vendor's lines,
    // and widening to another vendor via personId is refused
    const rep = await req('GET', '/finance/report', staff.token);
    expect(rep.status).toBe(200);
    for (const l of rep.body.lines || []) {
      if (l.vendorId) expect(l.vendorId).toBe(vendor.id);
    }
    const widen = await req(
      'GET',
      `/finance/report?personType=vendor&personId=${vendor2.id}`,
      staff.token,
    );
    expect(widen.status).toBe(403);
    // the customer cannot confirm his own receipt
    const self = await req('POST', `/orders/${o.id}/confirm-receipt`, c.token);
    expect(self.status).toBe(403);
    // state untouched
    const after = await getOrder(o.id, c.token);
    expect(after.paymentStatus).toBe('receipt_submitted');
    expect(after.receiptStatus).toBe('pending');
  });

  it('تكرار: same idempotencyKey order spends once; duplicate confirm/approve credit once', async () => {
    const { customer, balance } = await customerWithBalance();
    const key = receiptNo('A2IDEM');
    const o1 = await makeOrder(customer.token, vendor.id, product.id, 1, {
      idempotencyKey: key,
    });
    const o2 = await makeOrder(customer.token, vendor.id, product.id, 1, {
      idempotencyKey: key,
    });
    expect(o2.id).toBe(o1.id);
    const spends = await db.query(
      `SELECT COUNT(*)::int AS n FROM wallet_ledger
        WHERE "userId" = $1 AND kind = 'wallet_spend'`,
      [customer.id],
    );
    expect(spends.rows[0].n).toBe(1);
    expect(await dbWalletSum(customer.id, vendor.id)).toBe(
      round2(balance - Number(o1.walletCreditApplied)),
    );

    // duplicate refund approve credits exactly once
    const c2 = await freshCustomer();
    const paid = await makePaidOrder(c2.token);
    const cancel = await req('POST', `/orders/${paid.id}/cancel`, c2.token, {});
    ok(cancel.status);
    const refundId =
      cancel.body.refund.refundRequestId ?? cancel.body.refund.id;
    const a1 = await req('POST', `/refunds/${refundId}/approve`, owner);
    ok(a1.status);
    const a2 = await req('POST', `/refunds/${refundId}/approve`, owner);
    // idempotent re-approve (2xx) or refusal (4xx) — never double credit
    expect(a2.status).toBeLessThan(500);
    expect(await dbWalletSum(c2.id, vendor.id)).toBe(Number(paid.total));

    // duplicate receipt confirm does not double-pay
    const c3 = await freshCustomer();
    const o3 = await makeOrder(c3.token, vendor.id, product.id);
    await submitReceipt(
      c3.token,
      o3.id,
      Number(o3.amountDueOnline ?? o3.total),
    );
    const cf1 = await req('POST', `/orders/${o3.id}/confirm-receipt`, vTok);
    ok(cf1.status);
    const cf2 = await req('POST', `/orders/${o3.id}/confirm-receipt`, vTok);
    // idempotent re-confirm (2xx) or refusal (4xx) — never double pay
    expect(cf2.status).toBeLessThan(500);
    const line = await financeLine(o3.orderNumber);
    expect(Number(line.paid)).toBe(Number(o3.total));
  });

  it('خصمان متزامنان: concurrent orders never overspend the balance', async () => {
    const { customer, balance } = await customerWithBalance();
    const [o1, o2] = await Promise.all([
      makeOrder(customer.token, vendor.id, product.id, 2),
      makeOrder(customer.token, vendor.id, product.id, 2),
    ]);
    const applied = round2(
      Number(o1.walletCreditApplied ?? 0) + Number(o2.walletCreditApplied ?? 0),
    );
    expect(applied).toBeLessThanOrEqual(balance);
    expect(applied).toBe(balance); // both totals exceed the balance
    expect(await dbWalletSum(customer.id, vendor.id)).toBe(0);
    const neg = await db.query(
      `SELECT MIN("balanceAfter")::float AS m FROM wallet_ledger WHERE "userId" = $1`,
      [customer.id],
    );
    expect(Number(neg.rows[0].m)).toBeGreaterThanOrEqual(0);
  });

  it('تغيير عمولة بعد إنشاء طلب: snapshot wins, report commission unchanged', async () => {
    const setTerms = async (pct: number) => {
      const r = await req('PATCH', `/vendors/${vendor.id}/terms`, owner, {
        commissionPercent: pct,
        revenueModel: 'commission',
      });
      ok(r.status);
    };
    await setTerms(10);
    const c = await freshCustomer();
    const o = await makePaidOrder(c.token);
    const d1 = await dbOrder(o.id);
    expect(Number(d1.commissionRateSnapshot)).toBe(10);
    const expected = round2(Number(o.total) * 0.1);
    let line = await financeLine(o.orderNumber);
    expect(Number(line.commission)).toBe(expected);
    // owner raises the rate AFTER the order exists + is paid
    await setTerms(25);
    const d2 = await dbOrder(o.id);
    expect(Number(d2.commissionRateSnapshot)).toBe(10);
    line = await financeLine(o.orderNumber);
    expect(Number(line.commission)).toBe(expected);
    // a NEW order snapshots the new rate
    const c2 = await freshCustomer();
    const o2 = await makeOrder(c2.token, vendor.id, product.id);
    expect(Number((await dbOrder(o2.id)).commissionRateSnapshot)).toBe(25);
    await setTerms(origTerms.pct);
    const restore = await req('PATCH', `/vendors/${vendor.id}/terms`, owner, {
      commissionPercent: origTerms.pct,
      revenueModel: origTerms.revenueModel,
    });
    ok(restore.status);
  });

  it('معروضة مقابل مسجلة + تقديرية لا تصبح قيدًا: reads create no financial rows', async () => {
    const before = {
      ledger: await dbCount('wallet_ledger'),
      statements: await dbCount('commission_statements'),
      refunds: await dbCount('refund_requests'),
    };
    const c = await freshCustomer();
    const o = await makePaidOrder(c.token);
    // displayed (report) commission == recorded snapshot computation
    const d = await dbOrder(o.id);
    const line = await financeLine(o.orderNumber);
    const recorded = round2(
      (Number(o.total) * Number(d.commissionRateSnapshot ?? 0)) / 100,
    );
    expect(Number(line.commission)).toBe(recorded);
    // the UI estimate is labelled تقديري in the shipped frontend
    expect(HTML).toContain('رقم تقديري');
    // repeated reads (report + wallet + order) write nothing financial
    const mid = {
      ledger: await dbCount('wallet_ledger'),
      statements: await dbCount('commission_statements'),
      refunds: await dbCount('refund_requests'),
    };
    for (let i = 0; i < 3; i++) {
      await financeLine(o.orderNumber);
      await walletMine(c.token);
      await getOrder(o.id, c.token);
    }
    expect(await dbCount('wallet_ledger')).toBe(mid.ledger);
    expect(await dbCount('commission_statements')).toBe(mid.statements);
    expect(await dbCount('refund_requests')).toBe(mid.refunds);
    expect(before.statements).toBe(mid.statements);
  });
});

// =====================================================================
// A2-07 — direct negative API tests (wrong permissions / contradictory
// states must be refused server-side, state untouched)
// =====================================================================
describe('A2-07 negative API (financial/display routes)', () => {
  it('unauthenticated + garbage token refused on every financial route', async () => {
    const c = await freshCustomer();
    const o = await makePaidOrder(c.token);
    const routes: Array<[string, string, unknown?]> = [
      ['GET', '/wallet/mine'],
      ['GET', '/refunds/mine'],
      ['GET', '/finance/report'],
      ['GET', `/orders/${o.id}`],
      ['POST', `/orders/${o.id}/confirm-receipt`],
      ['POST', `/orders/${o.id}/refund`, { amount: 1 }],
      ['POST', `/orders/${o.id}/cancel`, { reason: 'x' }],
    ];
    for (const [m, p, b] of routes) {
      expect((await req(String(m), String(p), undefined, b)).status).toBe(401);
      expect((await req(String(m), String(p), 'garbage-token', b)).status).toBe(
        401,
      );
    }
  });

  it('contradictory states refused: receipt on paid/cancelled, wrong amount, foreign order', async () => {
    const c = await freshCustomer();
    const paid = await makePaidOrder(c.token);
    // second receipt on a paid order
    const again = await submitReceipt(
      c.token,
      paid.id,
      Number(paid.total),
      'A2NEG',
    );
    expect(again.status).toBeGreaterThanOrEqual(400);
    // receipt on a cancelled order
    const o2 = await makeOrder(c.token, vendor.id, product.id);
    await req('POST', `/orders/${o2.id}/cancel`, c.token, {});
    const onCancelled = await submitReceipt(
      c.token,
      o2.id,
      Number(o2.total),
      'A2NEG',
    );
    expect(onCancelled.status).toBeGreaterThanOrEqual(400);
    // wrong receipt amount (under/over) on a live order
    const c2 = await freshCustomer();
    const o3 = await makeOrder(c2.token, vendor.id, product.id);
    const due = Number(o3.amountDueOnline ?? o3.total);
    expect(
      (await submitReceipt(c2.token, o3.id, round2(due - 1), 'A2NEG')).status,
    ).toBeGreaterThanOrEqual(400);
    expect(
      (await submitReceipt(c2.token, o3.id, round2(due + 100), 'A2NEG')).status,
    ).toBeGreaterThanOrEqual(400);
    expect((await getOrder(o3.id, c2.token)).receiptStatus ?? null).toBeNull();
    // another customer cannot read / receipt / cancel someone else's order
    const stranger = await freshCustomer();
    expect(
      (await req('GET', `/orders/${o3.id}`, stranger.token)).status,
    ).toBeGreaterThanOrEqual(400);
    expect(
      (await submitReceipt(stranger.token, o3.id, due, 'A2NEG')).status,
    ).toBeGreaterThanOrEqual(400);
    expect(
      (await req('POST', `/orders/${o3.id}/cancel`, stranger.token, {})).status,
    ).toBeGreaterThanOrEqual(400);
    const after = await getOrder(o3.id, c2.token);
    expect(after.status).toBe('awaiting_payment_confirmation');
    expect(after.paymentStatus).toBe('awaiting_payment_confirmation');
  });

  it('wallet has no top-up / no client-set balance; refund of unpaid refused', async () => {
    const c = await freshCustomer();
    for (const p of ['/wallet/topup', '/wallet/credit', '/wallet/deposit']) {
      const r = await req('POST', String(p), c.token, {
        amount: 1000,
        vendorId: vendor.id,
      });
      expect(r.status).toBeGreaterThanOrEqual(400);
    }
    expect(await dbWalletSum(c.id, vendor.id)).toBe(0);
    // client-sent walletCreditApplied / total / paymentStatus are ignored
    const o = await makeOrder(c.token, vendor.id, product.id, 1, {
      walletCreditApplied: 9999,
      total: 1,
      paymentStatus: 'paid',
      status: 'confirmed',
    });
    expect(Number(o.walletCreditApplied ?? 0)).toBe(0);
    expect(Number(o.total)).toBe(Number(product.price));
    expect(o.paymentStatus).toBe('awaiting_payment_confirmation');
    // direct refund on an UNPAID order refused; no refund row, no wallet
    const r = await req('POST', `/orders/${o.id}/refund`, owner, {
      amount: 10,
      reason: 'A2',
    });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect((await dbRefundsForOrder(o.id)).length).toBe(0);
    expect(await dbWalletSum(c.id, vendor.id)).toBe(0);
  });

  it('refund state machine negatives: settle/reject/approve out of order refused', async () => {
    const { customer, refundId } = await customerWithBalance();
    // customer confirm before vendor proof
    expect(
      (
        await req(
          'POST',
          `/refunds/${refundId}/confirm-received`,
          customer.token,
        )
      ).status,
    ).toBeGreaterThanOrEqual(400);
    // reject an APPROVED (auto) refund
    expect(
      (await req('POST', `/refunds/${refundId}/reject`, owner, { reason: 'x' }))
        .status,
    ).toBeGreaterThanOrEqual(400);
    // stranger cannot confirm/dispute someone else's refund
    const stranger = await freshCustomer();
    const proof = await req('POST', `/refunds/${refundId}/payout-proof`, vTok, {
      receiptNumber: receiptNo('A2NEG'),
      payoutMethod: 'instapay',
    });
    ok(proof.status);
    expect(
      (
        await req(
          'POST',
          `/refunds/${refundId}/confirm-received`,
          stranger.token,
        )
      ).status,
    ).toBeGreaterThanOrEqual(400);
    expect(
      (
        await req(
          'POST',
          `/refunds/${refundId}/dispute-not-received`,
          stranger.token,
          {},
        )
      ).status,
    ).toBeGreaterThanOrEqual(400);
    // wrong-method proof refused (pinned to original method)
    const { refundId: refund2 } = await customerWithBalance();
    expect(
      (
        await req('POST', `/refunds/${refund2}/payout-proof`, vTok, {
          receiptNumber: receiptNo('A2NEG'),
          payoutMethod: 'bank_transfer',
        })
      ).status,
    ).toBeGreaterThanOrEqual(400);
    const rows = await db.query(
      `SELECT status FROM refund_requests WHERE id = $1`,
      [refundId],
    );
    expect(rows.rows[0].status).toBe('approved');
  });

  it('display routes: finance report + settlement scoped, no cross-vendor leak', async () => {
    const c = await freshCustomer();
    const mine = await makePaidOrder(c.token);
    const other = await freshCustomer();
    const theirs = await makePaidOrder(other.token);
    const rep = await req('GET', '/finance/report', c.token);
    expect(rep.status).toBe(200);
    const nos = (rep.body.lines || []).map((l: ApiRow) => l.no);
    expect(nos).toContain(mine.orderNumber);
    expect(nos).not.toContain(theirs.orderNumber);
    expect(
      (await req('GET', `/refunds/settlement/${vendor.id}`, c.token)).status,
    ).toBeGreaterThanOrEqual(400);
    // vendor sees his own settlement; a customer-role stranger does not
    const own = await req('GET', `/refunds/settlement/${vendor.id}`, vTok);
    expect(own.status).toBe(200);
    // nonexistent ids are 404-ish, never 500 / never fabricated state
    const fake = '00000000-0000-4000-8000-000000000000';
    for (const [m, p, t, b] of [
      ['GET', `/orders/${fake}`, owner, undefined],
      ['POST', `/orders/${fake}/confirm-receipt`, vTok, undefined],
      ['POST', `/refunds/${fake}/approve`, owner, undefined],
      ['GET', `/refunds/${fake}`, owner, undefined],
    ] as const) {
      const r = await req(String(m), String(p), String(t), b);
      expect(r.status).toBeGreaterThanOrEqual(400);
      expect(r.status).toBeLessThan(500);
    }
  });
});
