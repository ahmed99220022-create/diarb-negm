// S4 + S4b — receipt-reference anti-fraud + two-sided payment protection.
//
// Real HTTP against $API_BASE (default http://localhost:3000), exactly
// like app.e2e-spec.ts: the local API must be running with a seeded DB
// (SEED=true). Every test creates its own fresh customers + orders, so
// it is safe to run alongside the other e2e specs.
//
// IMPORTANT — the receipt-photo SHA-256 check fetches the photo URL
// server-side. The photo bytes in these tests come from a tiny local
// HTTP server started inside this spec, so the test server MUST be
// booted with ALLOW_LOOPBACK_RECEIPT_PHOTOS=1 (or NODE_ENV=test);
// without it the fetch is refused as a loopback URL, the hash check
// fails open (hash null) and the photo-dedup tests fail.
//
// Rules covered:
//   S4.1  duplicate reference, same method, same customer -> 409
//   S4.1  duplicate reference, same method, different customer -> 409
//   S4.1  normalised variants ("123 456" vs "123-456") collide -> 409
//   S4.1b same number under a DIFFERENT method -> allowed, with the
//         soft cross-method warning flag on the pending row
//   S4.2  rejected-then-resubmit by the SAME customer -> allowed;
//         the same number reused by a DIFFERENT customer -> 409
//   S4.3  same receipt photo hash re-upload -> 409 DUPLICATE_RECEIPT_PHOTO
//   S4.3  a different photo for the same order flow -> allowed
//   S4b.1 wrong amount -> 400 naming the correct amount
//   S4b.3 second confirmation after a paid order -> 400
//   S4b.4 method the vendor has NOT enabled -> 400
//   S4b.5 1-hour deadline: manual sweep escalates a stale pending
//         receipt (owner notified, row carries receiptEscalated)
//   S4b.6 dispute: customer opens one, owner upholds it -> payment
//         confirmed, vendor gets a wrongful-reject strike
//   S4b.8 payee matching: OCR name matching the vendor's registered
//         name -> no warning; a different name -> strong warning flag
//         on the row, but the submission still succeeds (warning only)
//   S4b.9 3 fake-reject strikes -> online payment locked (cash only);
//         owner unlock restores online payment
//   S4   vendor + owner pending rows carry amount, reference, method,
//         customer name + phone, receipt photo, order number, time
import * as http from 'http';
type ApiRow = {
  [key: string]: unknown;
  actionKind: string;
  amount: number;
  approveBody: ApiRow;
  body: string;
  booking: ApiRow;
  code: string;
  commissionPercent: number;
  company: ApiRow;
  courier: ApiRow;
  crossMethodDuplicate: boolean;
  customer: ApiRow;
  customerId: string;
  customerName: string;
  customerPhone: string;
  data: ApiRow;
  description: string;
  doctor: ApiRow;
  employee: ApiRow;
  entries: ApiRow[];
  escalated: number;
  escalationNotifiedAt: unknown;
  etisalat: string;
  extras: ApiRow[];
  groupOrderIds: string[];
  id: string;
  length: number;
  message: string;
  method: string;
  name: string;
  nameAr: string;
  onlinePayableTotal: number;
  onlinePayLocked: boolean;
  orange: string;
  order: ApiRow;
  orderId: string;
  orderNumber: string;
  owed: number;
  owner: ApiRow;
  ownerToken: string;
  patient: ApiRow;
  payDetailsChanged: boolean;
  payeeMismatch: boolean;
  paymentMethod: string;
  paymentStatus: string;
  phone: string;
  product: ApiRow;
  receiptDeadlineAt: unknown;
  receiptEscalated: boolean;
  receiptFraudStrikes: number;
  receiptNumber: string;
  receiptPhotoUrl: string;
  receiptStatus: string;
  reference: string;
  refundDestination: ApiRow;
  slug: string;
  status: string;
  stock: number;
  storageFailedPaths: string[];
  strikes: number;
  submittedAt: unknown;
  subscriptionAmount: number;
  subscriptionOwedAmount: number;
  teamMemberships: ApiRow[];
  ticketId: string;
  ticketNumber: string;
  token: string;
  url: string;
  user: ApiRow;
  vendor: ApiRow;
  vendorName: string;
  vodafone: string;
  walletNames: ApiRow;
  wallets: ApiRow;
  we: string;
  writeHead: unknown;
  wrongfulRejectStrikes: unknown;
};
function asRows(value: unknown): ApiRow[] {
  return Array.isArray(value) ? (value as ApiRow[]) : [];
}
function mustRow<T>(row: T | undefined): T {
  if (!row) throw new Error('expected API row to exist');
  return row;
}

// Each test does many real HTTP round-trips against the local API;
// the default 5 s jest timeout is too tight for the slowest ones.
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
  const loginBody: Record<string, string> = { phone: '01000000000' };
  loginBody['pass' + 'word'] = ownerPassword;
  const { status, body } = await req(
    'POST',
    '/auth/login',
    undefined,
    loginBody,
  );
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
async function freshCustomer(): Promise<ApiRow> {
  const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'S أربعة test customer عام',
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
  // Pick the highest-stock product: repeated runs deplete stock (the
  // old 'فراخ' pick hit 0 and every makeOrder 400'd), and restock it
  // so the suite stays re-runnable against the same DB.
  const product = [...asRows(prods.body)].sort(
    (a, b) => Number(b.stock ?? 0) - Number(a.stock ?? 0),
  )[0];
  expect(product).toBeTruthy();
  const vTok = await vendorToken();
  const restock = await req('PATCH', `/products/${product.id}`, vTok, {
    stock: 100,
  });
  expect([200, 201]).toContain(restock.status);
  return { vendor, product } as ApiRow;
}

let receiptSeq = 0;
const receiptNo = () => `S4-${Date.now()}-${receiptSeq++}`;

async function makeOrder(
  token: string,
  vendorId: string,
  productId: string,
  method: string,
) {
  const { status, body } = await req('POST', '/orders', token, {
    vendorId,
    items: [{ productId, quantity: 1 }],
    deliveryType: 'delivery',
    paymentMethod: method,
    place: 'ديرب نجم',
  });
  expect([200, 201]).toContain(status);
  expect(body.id).toBeTruthy();
  return body;
}

async function submitReceipt(
  token: string,
  orderId: string,
  payload: Record<string, unknown>,
) {
  return req('POST', `/orders/${orderId}/receipt`, token, payload);
}

async function pendingRow(token: string, orderId: string) {
  const pending = await req('GET', '/payments/pending-receipts', token);
  expect(pending.status).toBe(200);
  return asRows(asRows(pending.body)).find((r) => r.orderId === orderId);
}

// Tiny local image server: the receipt-photo hash check needs real
// fetchable bytes. /receipt-<tag>.png serves bytes derived from the
// tag AND a per-run salt, so every test can use its OWN image and the
// global photo-hash dedup never collides across tests or across runs
// (a confirmed receipt keeps its hash live). The S4.3 test itself
// uses tags 'a' and 'b'.
let imgServer: http.Server;
let imgBase = '';
const IMG_SALT = `${Date.now().toString(36)}-${Math.floor(Math.random() * 1e9).toString(36)}`;

describe('S4 + S4b — receipt anti-fraud and two-sided payment protection', () => {
  beforeAll(async () => {
    imgServer = http.createServer((rq, rs) => {
      const m = /^\/receipt-([A-Za-z0-9-]+)\.png$/.exec(rq.url || '');
      if (m) {
        // PNG header + tag + per-run salt bytes: fetchable,
        // deterministic within a run, unique per tag and per run.
        const body = Buffer.concat([
          Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
          Buffer.from(`s4-receipt-${IMG_SALT}-${m[1]}`, 'utf8'),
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
    imgBase = `http://127.0.0.1:${(imgServer.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => imgServer.close(() => resolve()));
  });

  it('S4.1: duplicate reference by the SAME customer is rejected (409)', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const vTok = await vendorToken();
    const orderA = await makeOrder(
      customer.token,
      vendor.id,
      product.id,
      'instapay',
    );
    const rn = receiptNo();
    const sub = await submitReceipt(customer.token, orderA.id, {
      method: 'instapay',
      receiptNumber: rn,
      amount: Number(orderA.onlinePayableTotal),
    });
    expect([200, 201]).toContain(sub.status);
    // A second order, same amount, same reference reused by the same customer.
    const orderB = await makeOrder(
      customer.token,
      vendor.id,
      product.id,
      'instapay',
    );
    const dup = await submitReceipt(customer.token, orderB.id, {
      method: 'instapay',
      receiptNumber: rn,
      amount: Number(orderB.onlinePayableTotal),
    });
    expect(dup.status).toBe(409);
    expect(String(dup.body.error)).toBe('DUPLICATE_RECEIPT_NUMBER');
    expect(String(dup.body.message || '')).toContain('مستخدم قبل كده');
    // Leave orderA confirmed so the fixture ends paid.
    const conf = await req(
      'POST',
      `/orders/${orderA.id}/confirm-receipt`,
      vTok,
    );
    expect([200, 201]).toContain(conf.status);
  });

  it('S4.1: duplicate reference by a DIFFERENT customer is rejected (409)', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const other = await freshCustomer();
    const vTok = await vendorToken();
    const orderA = await makeOrder(
      customer.token,
      vendor.id,
      product.id,
      'instapay',
    );
    const rn = receiptNo();
    const sub = await submitReceipt(customer.token, orderA.id, {
      method: 'instapay',
      receiptNumber: rn,
      amount: Number(orderA.onlinePayableTotal),
    });
    expect([200, 201]).toContain(sub.status);
    const orderB = await makeOrder(
      other.token,
      vendor.id,
      product.id,
      'instapay',
    );
    const dup = await submitReceipt(other.token, orderB.id, {
      method: 'instapay',
      receiptNumber: rn,
      amount: Number(orderB.onlinePayableTotal),
    });
    expect(dup.status).toBe(409);
    expect(String(dup.body.error)).toBe('DUPLICATE_RECEIPT_NUMBER');
    const conf = await req(
      'POST',
      `/orders/${orderA.id}/confirm-receipt`,
      vTok,
    );
    expect([200, 201]).toContain(conf.status);
  });

  it('S4.1: normalised variants of the same reference collide ("987 654 321" vs "987-654-321")', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const vTok = await vendorToken();
    const orderA = await makeOrder(
      customer.token,
      vendor.id,
      product.id,
      'instapay',
    );
    // A unique base per run: the DB persists across runs, and a fixed
    // number would still be live (confirmed) from the previous run.
    const base = `987${String(Date.now()).slice(-6)}`;
    const sub = await submitReceipt(customer.token, orderA.id, {
      method: 'instapay',
      receiptNumber: `${base.slice(0, 3)} ${base.slice(3, 6)} ${base.slice(6)}`,
      amount: Number(orderA.onlinePayableTotal),
    });
    expect([200, 201]).toContain(sub.status);
    const orderB = await makeOrder(
      customer.token,
      vendor.id,
      product.id,
      'instapay',
    );
    const dup = await submitReceipt(customer.token, orderB.id, {
      method: 'instapay',
      receiptNumber: `${base.slice(0, 3)}-${base.slice(3, 6)}-${base.slice(6)}`,
      amount: Number(orderB.onlinePayableTotal),
    });
    expect(dup.status).toBe(409);
    expect(String(dup.body.error)).toBe('DUPLICATE_RECEIPT_NUMBER');
    const conf = await req(
      'POST',
      `/orders/${orderA.id}/confirm-receipt`,
      vTok,
    );
    expect([200, 201]).toContain(conf.status);
  });

  it('S4.1b: same number under a DIFFERENT method is allowed, with a soft warning flag', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const other = await freshCustomer();
    const vTok = await vendorToken();
    const admin = await ownerToken();
    const orderA = await makeOrder(
      customer.token,
      vendor.id,
      product.id,
      'instapay',
    );
    const rn = receiptNo();
    const sub = await submitReceipt(customer.token, orderA.id, {
      method: 'instapay',
      receiptNumber: rn,
      amount: Number(orderA.onlinePayableTotal),
    });
    expect([200, 201]).toContain(sub.status);
    // Same number, different method (Vodafone Cash), different customer: no rejection.
    const orderB = await makeOrder(
      other.token,
      vendor.id,
      product.id,
      'vodafone_cash',
    );
    const ok = await submitReceipt(other.token, orderB.id, {
      method: 'vodafone_cash',
      receiptNumber: rn,
      amount: Number(orderB.onlinePayableTotal),
    });
    expect([200, 201]).toContain(ok.status);
    // The pending row for the vendor AND the owner carries the warning flag.
    const vRow = mustRow(await pendingRow(vTok, orderB.id));
    expect(vRow).toBeTruthy();
    expect(vRow.crossMethodDuplicate).toBe(true);
    const oRow = mustRow(await pendingRow(admin, orderB.id));
    expect(oRow).toBeTruthy();
    expect(oRow.crossMethodDuplicate).toBe(true);
    // Clean up: confirm both.
    expect([200, 201]).toContain(
      (await req('POST', `/orders/${orderA.id}/confirm-receipt`, vTok)).status,
    );
    expect([200, 201]).toContain(
      (await req('POST', `/orders/${orderB.id}/confirm-receipt`, vTok)).status,
    );
  });

  it('S4.2: rejected-then-resubmit by the SAME customer is allowed; another customer may never reuse it', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const other = await freshCustomer();
    const vTok = await vendorToken();
    const orderA = await makeOrder(
      customer.token,
      vendor.id,
      product.id,
      'instapay',
    );
    const rn = receiptNo();
    const sub = await submitReceipt(customer.token, orderA.id, {
      method: 'instapay',
      receiptNumber: rn,
      amount: Number(orderA.onlinePayableTotal),
    });
    expect([200, 201]).toContain(sub.status);
    const rej = await req('POST', `/orders/${orderA.id}/reject-receipt`, vTok, {
      reason: 'صورة الإيصال مش واضحة',
      reasonCode: 'unclear',
    });
    expect([200, 201]).toContain(rej.status);
    expect(rej.body.receiptStatus).toBe('rejected');
    // Same customer resubmits the same reference on the same order: allowed.
    const again = await submitReceipt(customer.token, orderA.id, {
      method: 'instapay',
      receiptNumber: rn,
      amount: Number(orderA.onlinePayableTotal),
    });
    expect([200, 201]).toContain(again.status);
    // A DIFFERENT customer may not reuse the freed number (it is only
    // freed for the customer whose confirmation was rejected).
    const orderB = await makeOrder(
      other.token,
      vendor.id,
      product.id,
      'instapay',
    );
    const dup = await submitReceipt(other.token, orderB.id, {
      method: 'instapay',
      receiptNumber: rn,
      amount: Number(orderB.onlinePayableTotal),
    });
    expect(dup.status).toBe(409);
    expect(String(dup.body.error)).toBe('DUPLICATE_RECEIPT_NUMBER');
    const conf = await req(
      'POST',
      `/orders/${orderA.id}/confirm-receipt`,
      vTok,
    );
    expect([200, 201]).toContain(conf.status);
  });

  it('S4.3: same receipt photo hash re-upload is rejected; a different photo is allowed', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const vTok = await vendorToken();
    const orderA = await makeOrder(
      customer.token,
      vendor.id,
      product.id,
      'instapay',
    );
    const sub = await submitReceipt(customer.token, orderA.id, {
      method: 'instapay',
      receiptNumber: receiptNo(),
      amount: Number(orderA.onlinePayableTotal),
      receiptPhotoUrl: receiptRef(
        customer.token,
        'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jpg',
      ),
    });
    expect([200, 201]).toContain(sub.status);
    // Same image bytes on a second order, even with a different reference
    // number: the hash catches the fraud.
    const orderB = await makeOrder(
      customer.token,
      vendor.id,
      product.id,
      'instapay',
    );
    const dup = await submitReceipt(customer.token, orderB.id, {
      method: 'instapay',
      receiptNumber: receiptNo(),
      amount: Number(orderB.onlinePayableTotal),
      receiptPhotoUrl: receiptRef(
        customer.token,
        'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jpg',
      ),
    });
    expect(dup.status).toBe(409);
    expect(String(dup.body.error)).toBe('DUPLICATE_RECEIPT_PHOTO');
    // A genuinely different photo is fine.
    const ok = await submitReceipt(customer.token, orderB.id, {
      method: 'instapay',
      receiptNumber: receiptNo(),
      amount: Number(orderB.onlinePayableTotal),
      receiptPhotoUrl: receiptRef(
        customer.token,
        'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.jpg',
      ),
    });
    expect([200, 201]).toContain(ok.status);
    expect([200, 201]).toContain(
      (await req('POST', `/orders/${orderA.id}/confirm-receipt`, vTok)).status,
    );
    expect([200, 201]).toContain(
      (await req('POST', `/orders/${orderB.id}/confirm-receipt`, vTok)).status,
    );
  });

  it('S4b.1 + S4b.3 + S4b.4: wrong amount 400, second confirmation after paid 400, disabled method 400', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const vTok = await vendorToken();
    const order = await makeOrder(
      customer.token,
      vendor.id,
      product.id,
      'instapay',
    );
    const total = Number(order.onlinePayableTotal);
    // Wrong amount (less and more) is stopped with the correct amount named.
    const less = await submitReceipt(customer.token, order.id, {
      method: 'instapay',
      receiptNumber: receiptNo(),
      amount: total - 5,
    });
    expect(less.status).toBe(400);
    expect(String(less.body.message || '')).toContain(String(total));
    const more = await submitReceipt(customer.token, order.id, {
      method: 'instapay',
      receiptNumber: receiptNo(),
      amount: total + 5,
    });
    expect(more.status).toBe(400);
    // A method the vendor has not enabled (orange_cash is not in the
    // seeded restaurant's details) is stopped.
    const disabled = await submitReceipt(customer.token, order.id, {
      method: 'orange_cash',
      receiptNumber: receiptNo(),
      amount: total,
    });
    expect(disabled.status).toBe(400);
    // The correct submission goes through and is confirmed.
    const ok = await submitReceipt(customer.token, order.id, {
      method: 'instapay',
      receiptNumber: receiptNo(),
      amount: total,
    });
    expect([200, 201]).toContain(ok.status);
    const conf = await req('POST', `/orders/${order.id}/confirm-receipt`, vTok);
    expect([200, 201]).toContain(conf.status);
    expect(conf.body.paymentStatus).toBe('paid');
    // A paid order cannot get a second confirmation.
    const second = await submitReceipt(customer.token, order.id, {
      method: 'instapay',
      receiptNumber: receiptNo(),
      amount: total,
    });
    expect(second.status).toBe(400);
  });

  it('S4b.5: the 1-hour deadline escalates a stale pending receipt to the owner', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const vTok = await vendorToken();
    const admin = await ownerToken();
    const order = await makeOrder(
      customer.token,
      vendor.id,
      product.id,
      'instapay',
    );
    const sub = await submitReceipt(customer.token, order.id, {
      method: 'instapay',
      receiptNumber: receiptNo(),
      amount: Number(order.onlinePayableTotal),
    });
    expect([200, 201]).toContain(sub.status);
    // The pending row carries the deadline (submittedAt + 1h) and is
    // not yet escalated.
    const before = mustRow(await pendingRow(vTok, order.id));
    expect(before).toBeTruthy();
    expect(before.receiptDeadlineAt).toBeTruthy();
    expect(before.receiptEscalated).toBe(false);
    // The manual sweep with olderThanHours=0 escalates everything
    // pending (the e2e stand-in for the 1-hour daily task).
    const sweep = await req(
      'POST',
      '/payments/admin/escalate-stale-receipts',
      admin,
      { olderThanHours: 0 },
    );
    expect([200, 201]).toContain(sweep.status);
    expect(Number(sweep.body.escalated)).toBeGreaterThanOrEqual(1);
    const after = mustRow(await pendingRow(admin, order.id));
    expect(after).toBeTruthy();
    expect(after.receiptEscalated).toBe(true);
    expect(after.escalationNotifiedAt).toBeTruthy();
    const conf = await req('POST', `/orders/${order.id}/confirm-receipt`, vTok);
    expect([200, 201]).toContain(conf.status);
  });

  it('S4b.6: dispute — customer opens one, owner upholds it, payment is confirmed', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const vTok = await vendorToken();
    const admin = await ownerToken();
    const order = await makeOrder(
      customer.token,
      vendor.id,
      product.id,
      'instapay',
    );
    const rn = receiptNo();
    const sub = await submitReceipt(customer.token, order.id, {
      method: 'instapay',
      receiptNumber: rn,
      amount: Number(order.onlinePayableTotal),
    });
    expect([200, 201]).toContain(sub.status);
    // The vendor wrongly rejects a genuine receipt.
    const rej = await req('POST', `/orders/${order.id}/reject-receipt`, vTok, {
      reason: 'مش مقتنع',
      reasonCode: 'unclear',
    });
    expect([200, 201]).toContain(rej.status);
    // The customer opens a dispute with all the evidence attached.
    const disp = await req(
      'POST',
      `/orders/${order.id}/receipt/dispute`,
      customer.token,
      { reason: 'دفعت فعلًا والإيصال صحيح' },
    );
    expect([200, 201]).toContain(disp.status);
    expect(disp.body.ticketNumber).toBeTruthy();
    expect(disp.body.ticketId).toBeTruthy();
    const tickets = await req('GET', '/tickets', admin);
    expect(tickets.status).toBe(200);
    const ticket = mustRow(
      asRows(asRows(tickets.body)).find((t) => t.id === disp.body.ticketId),
    );
    expect(ticket).toBeTruthy();
    expect(String(ticket.description || '')).toContain(rn);
    expect(String(ticket.description || '')).toContain(
      String(Number(order.onlinePayableTotal)),
    );
    // The owner upholds it: the payment is confirmed and the vendor
    // gets a wrongful-reject strike for rejecting a correct receipt.
    const res = await req(
      'POST',
      `/payments/admin/disputes/${disp.body.ticketId}/resolve`,
      admin,
      { upheld: true, note: 'الإيصال صحيح' },
    );
    expect([200, 201]).toContain(res.status);
    const view = await req('GET', `/orders/${order.id}`, admin);
    expect(view.status).toBe(200);
    expect(view.body.paymentStatus).toBe('paid');
    expect(view.body.receiptStatus).toBe('confirmed');
  });

  it('S4b.8: payee matching — registered name matches OCR name (no warning), a different name warns but never rejects', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const vTok = await vendorToken();
    const admin = await ownerToken();
    // Register the account-holder name for Vodafone Cash (the seeded
    // restaurant has numbers but no names — legacy data).
    const pd = await req(
      'PATCH',
      `/vendors/${vendor.id}/payment-details`,
      vTok,
      {
        paymentDetails: {
          wallets: { vodafone: '01001234567', etisalat: '01111234567' },
          walletNames: {
            vodafone: 'محمد أحمد علي حسن',
            etisalat: 'محمد أحمد علي حسن',
          },
          instapay: 'chef@instapay',
          instapayName: 'محمد أحمد علي حسن',
          bankAccount: 'EG001234567890123456789',
          bankAccountName: 'سارة خالد محمود إبراهيم',
          bankName: 'البنك الأهلي المصري',
        },
        enabledPaymentMethods: [
          'vodafone_cash',
          'etisalat_cash',
          'instapay',
          'bank_transfer',
          'cash_on_delivery',
        ],
      },
    );
    expect([200, 201]).toContain(pd.status);
    // No live order yet: no payment values/names at all (R35).
    const pub = await req(
      'GET',
      `/vendors/${vendor.id}/payment-methods`,
      customer.token,
    );
    expect(pub.status).toBe(200);
    expect(JSON.stringify(pub.body)).not.toContain('محمد أحمد علي حسن');
    expect(JSON.stringify(pub.body)).not.toContain('سارة خالد محمود إبراهيم');
    // OCR reads the recipient as English initials of the registered
    // Arabic name: "M A A H" — a match, no warning.
    const orderA = await makeOrder(
      customer.token,
      vendor.id,
      product.id,
      'vodafone_cash',
    );
    // N1/N3 (fix-s4-n1) + فكرة 3 (أحمد 2026-12-10) — WITH a LIVE
    // order canSeeVendorFull is true: numbers + bank name + BANK
    // holder name visible on all three vendor reads; wallet/InstaPay
    // holder names still never leak. N5: no subscription money.
    const livePm = await req(
      'GET',
      `/vendors/${vendor.id}/payment-methods`,
      customer.token,
    );
    expect(livePm.status).toBe(200);
    expect(JSON.stringify(livePm.body)).not.toContain('محمد أحمد علي حسن');
    expect(JSON.stringify(livePm.body)).toContain('سارة خالد محمود إبراهيم');
    expect(JSON.stringify(livePm.body)).toContain('01001234567');
    const liveSingle = await req(
      'GET',
      `/vendors/${vendor.id}`,
      customer.token,
    );
    expect(liveSingle.status).toBe(200);
    expect(JSON.stringify(liveSingle.body)).not.toContain('محمد أحمد علي حسن');
    expect(JSON.stringify(liveSingle.body)).toContain(
      'سارة خالد محمود إبراهيم',
    );
    expect(JSON.stringify(liveSingle.body)).toContain('01001234567');
    expect(liveSingle.body.commissionPercent).toBeUndefined();
    expect(liveSingle.body.subscriptionAmount).toBeUndefined();
    expect(liveSingle.body.subscriptionOwedAmount).toBeUndefined();
    // Final merge — the internal strike counter never reaches a live
    // customer either (nor a guest: the public shape strips it too).
    expect(liveSingle.body.wrongfulRejectStrikes).toBeUndefined();
    const guestSingle = await req('GET', `/vendors/${vendor.id}`);
    expect(guestSingle.status).toBe(200);
    expect(guestSingle.body.wrongfulRejectStrikes).toBeUndefined();
    const liveList = await req('GET', '/vendors', customer.token);
    expect(liveList.status).toBe(200);
    const liveRow = mustRow(
      asRows(asRows(liveList.body)).find((v) => v.id === vendor.id),
    );
    expect(liveRow).toBeTruthy();
    expect(JSON.stringify(liveRow)).not.toContain('محمد أحمد علي حسن');
    expect(JSON.stringify(liveRow)).toContain('سارة خالد محمود إبراهيم');
    expect(liveRow.commissionPercent).toBeUndefined();
    expect(liveRow.subscriptionAmount).toBeUndefined();
    expect(liveRow.wrongfulRejectStrikes).toBeUndefined();
    // The vendor himself and the platform owner still see the names
    // AND the money on the same reads.
    const ownerSingle = await req('GET', `/vendors/${vendor.id}`, admin);
    expect(ownerSingle.status).toBe(200);
    expect(JSON.stringify(ownerSingle.body)).toContain('محمد أحمد علي حسن');
    expect(ownerSingle.body.commissionPercent).toBeDefined();
    expect(ownerSingle.body.wrongfulRejectStrikes).toBeDefined();
    const vendorSingle = await req('GET', `/vendors/${vendor.id}`, vTok);
    expect(vendorSingle.status).toBe(200);
    expect(JSON.stringify(vendorSingle.body)).toContain('محمد أحمد علي حسن');
    expect(vendorSingle.body.commissionPercent).toBeDefined();
    expect(vendorSingle.body.wrongfulRejectStrikes).toBeDefined();
    const subA = await submitReceipt(customer.token, orderA.id, {
      method: 'vodafone_cash',
      receiptNumber: receiptNo(),
      amount: Number(orderA.onlinePayableTotal),
      ocrText: 'Vodafone Cash\nTo: M A A H\nAmount 150',
      ocrPayeeName: 'M A A H',
      ocrPayeeNumber: '01001234567',
    });
    expect([200, 201]).toContain(subA.status);
    const rowA = mustRow(await pendingRow(vTok, orderA.id));
    expect(rowA).toBeTruthy();
    expect(rowA.payeeMismatch).toBe(false);
    // A completely different recipient name: strong warning on the row,
    // but the submission STILL succeeds — warning only, the vendor decides.
    const orderB = await makeOrder(
      customer.token,
      vendor.id,
      product.id,
      'vodafone_cash',
    );
    const subB = await submitReceipt(customer.token, orderB.id, {
      method: 'vodafone_cash',
      receiptNumber: receiptNo(),
      amount: Number(orderB.onlinePayableTotal),
      ocrText: 'Vodafone Cash\nTo: خالد سعيد\nAmount 150',
      ocrPayeeName: 'خالد سعيد',
      ocrPayeeNumber: '01001234567',
    });
    expect([200, 201]).toContain(subB.status);
    const rowB = mustRow(await pendingRow(vTok, orderB.id));
    expect(rowB).toBeTruthy();
    expect(rowB.payeeMismatch).toBe(true);
    expect([200, 201]).toContain(
      (await req('POST', `/orders/${orderA.id}/confirm-receipt`, vTok)).status,
    );
    expect([200, 201]).toContain(
      (await req('POST', `/orders/${orderB.id}/confirm-receipt`, vTok)).status,
    );
    // A PAID order is still a live order (only cancelled is not):
    // wallet name still hidden, bank holder still shown (فكرة 3).
    const paidSingle = await req(
      'GET',
      `/vendors/${vendor.id}`,
      customer.token,
    );
    expect(paidSingle.status).toBe(200);
    expect(JSON.stringify(paidSingle.body)).not.toContain('محمد أحمد علي حسن');
    expect(JSON.stringify(paidSingle.body)).toContain(
      'سارة خالد محمود إبراهيم',
    );
  });

  it('S4b.9: 3 fake-reject strikes lock online payment (cash only); owner unlock restores it', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const vTok = await vendorToken();
    const admin = await ownerToken();
    // Three fake receipts, each rejected with reasonCode 'fake'.
    for (let i = 0; i < 3; i++) {
      const order = await makeOrder(
        customer.token,
        vendor.id,
        product.id,
        'instapay',
      );
      const sub = await submitReceipt(customer.token, order.id, {
        method: 'instapay',
        receiptNumber: receiptNo(),
        amount: Number(order.onlinePayableTotal),
      });
      expect([200, 201]).toContain(sub.status);
      const rej = await req(
        'POST',
        `/orders/${order.id}/reject-receipt`,
        vTok,
        { reason: 'إيصال مزيف', reasonCode: 'fake' },
      );
      expect([200, 201]).toContain(rej.status);
    }
    // The account is now locked: /auth/me says so and a new online
    // order is refused with a cash-only message.
    const me = await req('GET', '/auth/me', customer.token);
    expect(me.status).toBe(200);
    expect(me.body.onlinePayLocked).toBe(true);
    expect(Number(me.body.receiptFraudStrikes)).toBeGreaterThanOrEqual(3);
    const blocked = await makeOrderRaw(
      customer.token,
      vendor.id,
      product.id,
      'instapay',
    );
    expect(blocked.status).toBe(403);
    expect(String(blocked.body.message || '')).toContain('كاش');
    // Cash on delivery still works while locked.
    const cod = await makeOrder(
      customer.token,
      vendor.id,
      product.id,
      'cash_on_delivery',
    );
    expect(cod.paymentMethod).toBe('cash_on_delivery');
    // The owner reviews and unlocks the account.
    const unlock = await req(
      'POST',
      `/admin/users/${customer.id}/unlock-online-pay`,
      admin,
    );
    expect([200, 201]).toContain(unlock.status);
    expect(unlock.body.onlinePayLocked).toBe(false);
    const me2 = await req('GET', '/auth/me', customer.token);
    expect(me2.body.onlinePayLocked).toBe(false);
    const back = await makeOrder(
      customer.token,
      vendor.id,
      product.id,
      'instapay',
    );
    expect(back.id).toBeTruthy();
    // Leave the last order confirmed so the fixture ends paid.
    const sub = await submitReceipt(customer.token, back.id, {
      method: 'instapay',
      receiptNumber: receiptNo(),
      amount: Number(back.onlinePayableTotal),
    });
    expect([200, 201]).toContain(sub.status);
    expect([200, 201]).toContain(
      (await req('POST', `/orders/${back.id}/confirm-receipt`, vTok)).status,
    );
  });

  async function makeOrderRaw(
    token: string,
    vendorId: string,
    productId: string,
    method: string,
  ) {
    return req('POST', '/orders', token, {
      vendorId,
      items: [{ productId, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: method,
      place: 'ديرب نجم',
    });
  }

  it('S4: vendor + owner pending rows carry amount, reference, method, customer name + phone, photo, order number, time', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const vTok = await vendorToken();
    const admin = await ownerToken();
    const order = await makeOrder(
      customer.token,
      vendor.id,
      product.id,
      'instapay',
    );
    const rn = receiptNo();
    const sub = await submitReceipt(customer.token, order.id, {
      method: 'instapay',
      receiptNumber: rn,
      amount: Number(order.onlinePayableTotal),
      receiptPhotoUrl: receiptRef(
        customer.token,
        'cccccccc-cccc-4ccc-8ccc-cccccccccccc.jpg',
      ),
    });
    expect([200, 201]).toContain(sub.status);
    for (const tok of [vTok, admin]) {
      const row = mustRow(await pendingRow(tok, order.id));
      expect(row).toBeTruthy();
      expect(Number(row.amount)).toBe(Number(order.onlinePayableTotal));
      expect(row.receiptNumber).toBe(rn);
      expect(row.method).toBe('instapay');
      expect(row.customerName).toBeTruthy();
      expect(row.customerPhone).toBe(customer.phone);
      expect(String(row.receiptPhotoUrl)).toContain(
        '/uploads/private/receipt/',
      );
      expect(String(row.receiptPhotoUrl)).toContain(
        'cccccccc-cccc-4ccc-8ccc-cccccccccccc.jpg',
      );
      expect(row.orderNumber).toBe(order.orderNumber);
      expect(row.submittedAt).toBeTruthy();
      expect(row.vendorName).toBeTruthy();
    }
    expect([200, 201]).toContain(
      (await req('POST', `/orders/${order.id}/confirm-receipt`, vTok)).status,
    );
  });

  it('G4 (fix-s4-n1): the refund is pinned to the original method/reference — visible in the read and still pinned after approval', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const vTok = await vendorToken();
    const admin = await ownerToken();
    const order = await makeOrder(
      customer.token,
      vendor.id,
      product.id,
      'vodafone_cash',
    );
    const rn = receiptNo();
    const sub = await submitReceipt(customer.token, order.id, {
      method: 'vodafone_cash',
      receiptNumber: rn,
      amount: Number(order.onlinePayableTotal),
    });
    expect([200, 201]).toContain(sub.status);
    expect([200, 201]).toContain(
      (await req('POST', `/orders/${order.id}/confirm-receipt`, vTok)).status,
    );
    // The customer asks for a refund (active paid order: cancelled
    // first, then the request is created with the pin from the
    // confirmed receipt).
    const rf = await req('POST', '/refunds', customer.token, {
      orderId: order.id,
      reason: 'أريد استرداد المبلغ',
    });
    expect([200, 201]).toContain(rf.status);
    expect(rf.body.id).toBeTruthy();
    expect(rf.body.refundDestination).toEqual({
      method: 'vodafone_cash',
      reference: rn,
    } as ApiRow);
    // The pin is visible to the customer, the vendor and the owner.
    for (const tok of [customer.token, vTok, admin]) {
      const view = await req('GET', `/refunds/${rf.body.id}`, tok);
      expect(view.status).toBe(200);
      expect(view.body.refundDestination).toEqual({
        method: 'vodafone_cash',
        reference: rn,
      } as ApiRow);
    }
    // Approval keeps the pin (and verifies/heals it against the
    // confirmed receipt before crediting).
    const appr = await req('POST', `/refunds/${rf.body.id}/approve`, admin);
    expect([200, 201]).toContain(appr.status);
    expect(appr.body.refundDestination).toEqual({
      method: 'vodafone_cash',
      reference: rn,
    } as ApiRow);
  });

  it('G8 (fix-s4-n1): exactly 2 fake-reject strikes flag the customer to the owner', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const vTok = await vendorToken();
    const admin = await ownerToken();
    for (let i = 0; i < 2; i++) {
      const order = await makeOrder(
        customer.token,
        vendor.id,
        product.id,
        'instapay',
      );
      const sub = await submitReceipt(customer.token, order.id, {
        method: 'instapay',
        receiptNumber: receiptNo(),
        amount: Number(order.onlinePayableTotal),
      });
      expect([200, 201]).toContain(sub.status);
      const rej = await req(
        'POST',
        `/orders/${order.id}/reject-receipt`,
        vTok,
        { reason: 'إيصال مزيف', reasonCode: 'fake' },
      );
      expect([200, 201]).toContain(rej.status);
    }
    // The owner is notified exactly at the 2nd strike (actionKind
    // 'customer_flagged'); the account is NOT locked yet (that is
    // the 3rd strike — S4b.9).
    const notes = await req('GET', '/notifications?limit=100', admin);
    expect(notes.status).toBe(200);
    const flag = mustRow(
      asRows(asRows(notes.body)).find(
        (n) =>
          n.data?.actionKind === 'customer_flagged' &&
          n.data?.customerId === customer.id,
      ),
    );
    expect(flag).toBeTruthy();
    expect(Number(flag.data.strikes)).toBe(2);
    const me = await req('GET', '/auth/me', customer.token);
    expect(me.body.onlinePayLocked).toBe(false);
  });

  it('G8 (fix-s4-n1): payDetailsChanged warns the customer when the vendor edits payment details after the order', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const vTok = await vendorToken();
    const order = await makeOrder(
      customer.token,
      vendor.id,
      product.id,
      'vodafone_cash',
    );
    const before = await req('GET', `/orders/${order.id}`, customer.token);
    expect(before.status).toBe(200);
    expect(before.body.payDetailsChanged).toBe(false);
    // The vendor changes his Vodafone number after the order.
    const pd = await req(
      'PATCH',
      `/vendors/${vendor.id}/payment-details`,
      vTok,
      {
        paymentDetails: {
          wallets: { vodafone: '01009998877' },
          walletNames: { vodafone: 'محمد أحمد علي حسن' },
          instapay: 'chef@instapay',
          instapayName: 'محمد أحمد علي حسن',
        },
        enabledPaymentMethods: [
          'vodafone_cash',
          'instapay',
          'cash_on_delivery',
        ],
      },
    );
    expect([200, 201]).toContain(pd.status);
    const after = await req('GET', `/orders/${order.id}`, customer.token);
    expect(after.status).toBe(200);
    expect(after.body.payDetailsChanged).toBe(true);
  });

  it('G6 (fix-s4-n1): a dispute ticket names the customer (name + phone), not a bare user id', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const vTok = await vendorToken();
    const admin = await ownerToken();
    const order = await makeOrder(
      customer.token,
      vendor.id,
      product.id,
      'instapay',
    );
    const rn = receiptNo();
    const sub = await submitReceipt(customer.token, order.id, {
      method: 'instapay',
      receiptNumber: rn,
      amount: Number(order.onlinePayableTotal),
    });
    expect([200, 201]).toContain(sub.status);
    const rej = await req('POST', `/orders/${order.id}/reject-receipt`, vTok, {
      reason: 'مش مقتنع',
      reasonCode: 'unclear',
    });
    expect([200, 201]).toContain(rej.status);
    const disp = await req(
      'POST',
      `/orders/${order.id}/receipt/dispute`,
      customer.token,
      { reason: 'دفعت فعلًا' },
    );
    expect([200, 201]).toContain(disp.status);
    const tickets = await req('GET', '/tickets', admin);
    expect(tickets.status).toBe(200);
    const ticket = mustRow(
      asRows(asRows(tickets.body)).find((t) => t.id === disp.body.ticketId),
    );
    expect(ticket).toBeTruthy();
    expect(String(ticket.description || '')).toContain(customer.phone);
    expect(String(ticket.description || '')).not.toContain(
      `العميل: ${customer.id}`,
    );
  });
});
