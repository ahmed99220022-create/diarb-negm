// Role-audit fix round — PATCH-cancel refund gap.
//
// Real HTTP against $API_BASE (default http://localhost:3000).
// The local API must be running with a seeded DB (SEED=true), exactly
// like app.e2e-spec.ts. No seed/reset calls here: every test creates
// its own fresh customer + orders, so it is safe to run alongside the
// other e2e specs.
//
// The gap (coordinator decision 5, left unowned): cancelling a PAID
// order via PATCH /orders/:id/status {status:'cancelled'} created NO
// refund request at all — unlike POST /orders/:id/cancel
// (doCancelOrder), which always creates one. The money silently
// vanished. The fix mirrors doCancelOrder inside setOrderStatus:
// compute the refund before the status flips (pre-cancel status +
// dispatch signal), create the request after the save, reverse wallet
// credit on unpaid orders, and return the refund block in the reply.
//
// - PATCH-cancel a paid order -> AUTO-APPROVED refund for the full
//   paid amount (refund loop 2026-12-08: a vendor/owner cancel credits
//   the wallet at cancel time — no owner review), visible in
//   GET /refunds and GET /refunds/mine with the order-number snapshot,
//   and the amount lands in GET /wallet/mine. A reason is mandatory
//   for cancelling a paid order.
// - PATCH-cancel an unpaid COD order -> the visible zero-amount
//   rejected auto-refund (rule 'not_paid'), exactly like the
//   POST /cancel path — behaviour unchanged.
// - PATCH-cancel an already-cancelled order -> no second request
//   (createRefundRequest dedups; the already-cancelled guard skips).
// - PATCH-cancel detaches the delivery task (coordinator follow-up
//   on the adjacent gap): a confirmed COD order's pool job is
//   cancelled and the courier freed, exactly like POST /cancel.

/**
 * Shape of the JSON objects this suite reads from the API: every field
 * the suite touches, typed as the suite uses it. List endpoints return
 * ApiBody[] (cast at the call site); nested objects reuse this shape.
 */
interface ApiBody {
  [key: string]: unknown;
  amount: number;
  balance: number;
  code: string;
  courierId: string | null;
  groupOrderIds: string[];
  id: string;
  items: ApiBody[];
  length: number;
  nameAr: string;
  onlinePayableTotal: number;
  orderDeleted: boolean;
  orderId: string;
  orderNumber: string;
  paymentStatus: string;
  payoutState: string;
  perVendor: ApiBody[];
  refund: ApiBody;
  requestNumber: string;
  rule: string;
  status: string;
  token: string;
  total: number;
  vendorId: string;
}
const BASE = process.env.API_BASE || 'http://localhost:3000';

async function get(path: string) {
  const res = await fetch(BASE + path);
  const body = (await res.json().catch(() => ({}))) as ApiBody;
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
  const body = (await res.json().catch(() => ({}))) as ApiBody;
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
async function freshCustomer() {
  const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'R واحد واحد test user عام',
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
  return { id: body.id, token: v.body.token, phone };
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
const vendorToken = () => seedLogin('01000000001', seedPassword());

async function seededRestaurant() {
  const vendors = await get('/vendors');
  expect(vendors.status).toBe(200);
  const vendor = (vendors.body as unknown as ApiBody[]).find((v) =>
    v.nameAr.includes('الشيف'),
  )!;
  expect(vendor).toBeTruthy();
  const prods = await get(`/vendors/${vendor.id}/products`);
  expect(prods.status).toBe(200);
  const product = (prods.body as unknown as ApiBody[]).find((p) =>
    p.nameAr.includes('فراخ'),
  )!;
  expect(product).toBeTruthy();
  return { vendor, product };
}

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
  expect(body.orderNumber).toBeTruthy();
  return body;
}

async function makePaidOrder(
  customerToken: string,
  vTok: string,
  vendorId: string,
  productId: string,
) {
  const order = await makeOrder(customerToken, vendorId, productId, 'instapay');
  const rn = `RPC-${Date.now()}-${receiptSeq++}`;
  const sub = await req('POST', `/orders/${order.id}/receipt`, customerToken, {
    method: 'instapay',
    receiptNumber: rn,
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

async function refundsMine(token: string) {
  const r = await req('GET', '/refunds/mine', token);
  expect(r.status).toBe(200);
  const list = Array.isArray(r.body)
    ? (r.body as unknown as ApiBody[])
    : (r.body.items ?? []);
  expect(Array.isArray(list)).toBe(true);
  return list;
}

async function refundsAll(admin: string) {
  const r = await req('GET', '/refunds', admin);
  expect(r.status).toBe(200);
  const list = Array.isArray(r.body)
    ? (r.body as unknown as ApiBody[])
    : (r.body.items ?? []);
  expect(Array.isArray(list)).toBe(true);
  return list;
}

describe('Role-audit fix round — PATCH-cancel creates a refund request', () => {
  it('PATCH-cancel a PAID order creates an AUTO-APPROVED refund for the full paid amount (refund loop)', async () => {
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
    expect(paidTotal).toBeGreaterThan(0);

    // Refund loop §1 — a reason is mandatory for cancelling a paid order.
    const noReason = await req('PATCH', `/orders/${order.id}/status`, vTok, {
      status: 'cancelled',
    });
    expect(noReason.status).toBe(400);

    const cancel = await req('PATCH', `/orders/${order.id}/status`, vTok, {
      status: 'cancelled',
      reason: 'المنتج خلص من المخزن',
    });
    expect([200, 201]).toContain(cancel.status);
    expect(cancel.body.status).toBe('cancelled');
    // The reply carries the refund block, like POST /cancel does.
    expect(cancel.body.refund).toBeTruthy();
    expect(Number(cancel.body.refund.amount)).toBe(paidTotal);
    expect(cancel.body.refund.rule).toBe('order_preparing_full');
    expect(cancel.body.refund.requestNumber).toBeTruthy();
    // Refund loop: vendor cancel auto-approves — the credit lands at cancel.
    expect(cancel.body.refund.status).toBe('approved');

    // The customer sees it in their own refunds list, with the
    // order-number snapshot.
    const mine = await refundsMine(customer.token);
    const rf = mine.find((r: ApiBody) => r.orderId === order.id)!;
    expect(rf).toBeTruthy();
    expect(Number(rf.amount)).toBe(paidTotal);
    expect(rf.status).toBe('approved');
    expect(rf.rule).toBe('order_preparing_full');
    expect(rf.orderNumber).toBe(order.orderNumber);
    expect(rf.orderDeleted).toBe(false);
    expect(rf.requestNumber).toBe(cancel.body.refund.requestNumber);
    expect(rf.payoutState).toBe('awaiting_vendor_payment');
    // And the owner sees it in the platform-wide list.
    const all = await refundsAll(admin);
    expect(all.some((r: ApiBody) => r.requestNumber === rf.requestNumber)).toBe(
      true,
    );
    // And the wallet actually holds the money for this vendor.
    const w = await req('GET', '/wallet/mine', customer.token);
    expect(w.status).toBe(200);
    const pv = (w.body.perVendor || []).find(
      (p: ApiBody) => p.vendorId === vendor.id,
    )!;
    expect(pv).toBeTruthy();
    expect(Number(pv.balance)).toBe(paidTotal);
  }, 120000);

  it('PATCH-cancel an unpaid COD order keeps the zero-amount auto-refund behaviour', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const vTok = await vendorToken();
    const order = await makeOrder(
      customer.token,
      vendor.id,
      product.id,
      'cash_on_delivery',
    );
    expect(order.paymentStatus).not.toBe('paid');

    const cancel = await req('PATCH', `/orders/${order.id}/status`, vTok, {
      status: 'cancelled',
    });
    expect([200, 201]).toContain(cancel.status);
    expect(cancel.body.status).toBe('cancelled');
    expect(cancel.body.refund).toBeTruthy();
    expect(Number(cancel.body.refund.amount)).toBe(0);
    expect(cancel.body.refund.rule).toBe('not_paid');
    expect(cancel.body.refund.status).toBe('rejected');
    expect(cancel.body.refund.requestNumber).toBeTruthy();

    const mine = await refundsMine(customer.token);
    const rf = mine.find((r: ApiBody) => r.orderId === order.id)!;
    expect(rf).toBeTruthy();
    expect(Number(rf.amount)).toBe(0);
    expect(rf.status).toBe('rejected');
    expect(rf.rule).toBe('not_paid');
    expect(rf.orderNumber).toBe(order.orderNumber);
  }, 120000);

  it('PATCH-cancel an already-cancelled order creates no second refund request', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const vTok = await vendorToken();
    const order = await makePaidOrder(
      customer.token,
      vTok,
      vendor.id,
      product.id,
    );

    const first = await req('PATCH', `/orders/${order.id}/status`, vTok, {
      status: 'cancelled',
      reason: 'المنتج خلص من المخزن',
    });
    expect([200, 201]).toContain(first.status);
    expect(first.body.refund?.requestNumber).toBeTruthy();
    const second = await req('PATCH', `/orders/${order.id}/status`, vTok, {
      status: 'cancelled',
      reason: 'مرة تانية',
    });
    expect([200, 201]).toContain(second.status);
    expect(second.body.status).toBe('cancelled');
    // No refund block on the no-op second cancel.
    expect(second.body.refund).toBeFalsy();

    const mine = await refundsMine(customer.token);
    const rows = mine.filter((r: ApiBody) => r.orderId === order.id);
    expect(rows.length).toBe(1);
    expect(rows[0].requestNumber).toBe(first.body.refund.requestNumber);
  }, 120000);

  it('PATCH-cancel detaches the delivery task (like POST /cancel), freeing the courier', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const vTok = await vendorToken();
    const admin = await ownerToken();
    const order = await makeOrder(
      customer.token,
      vendor.id,
      product.id,
      'cash_on_delivery',
    );
    // Confirming a COD order puts it into the courier pool — the
    // delivery task is created by setOrderStatus itself.
    const conf = await req('PATCH', `/orders/${order.id}/status`, vTok, {
      status: 'confirmed',
    });
    expect([200, 201]).toContain(conf.status);
    expect(conf.body.status).toBe('confirmed');

    async function taskForOrder() {
      const r = await req('GET', '/deliveries', admin);
      expect(r.status).toBe(200);
      const list = Array.isArray(r.body)
        ? (r.body as unknown as ApiBody[])
        : (r.body.items ?? []);
      return list.find(
        (d: ApiBody) =>
          d.orderId === order.id ||
          (Array.isArray(d.groupOrderIds) &&
            d.groupOrderIds.includes(order.id)),
      )!;
    }
    const before = await taskForOrder();
    expect(before).toBeTruthy();
    expect(['pending', 'accepted', 'picked_up', 'on_way']).toContain(
      before.status,
    );

    const cancel = await req('PATCH', `/orders/${order.id}/status`, vTok, {
      status: 'cancelled',
    });
    expect([200, 201]).toContain(cancel.status);
    expect(cancel.body.status).toBe('cancelled');

    // Single-member job: the task is cancelled and the courier freed
    // — it must NOT stay an active job in the pool.
    const after = await taskForOrder();
    expect(after).toBeTruthy();
    expect(after.status).toBe('cancelled');
    expect(after.courierId ?? null).toBeNull();
  }, 120000);
});
