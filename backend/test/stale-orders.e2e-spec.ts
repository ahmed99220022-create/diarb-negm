// stale-orders e2e (Ahmed 2026-12-09): الطلبات المتأخرة بدون دفع.
// Real HTTP against $API_BASE on a FRESH seed (run-e2e.sh boots
// PG :5531 + API :3317, SEED=true). No live data, no merge.
// Covers: detection at +24h, the 6h reminder gate + second reminder,
// cancel with the permission / without it / without a reason, the
// four-party notification, reminders stopping after cancel, and the
// exclusions (fresh order, COD, pending receipt).

interface ApiBody {
  cancelledAt: unknown;
  cancelledBy: string;
  cancelledByName: string;
  cancelReason: string;
  code: unknown;
  id: string;
  onlinePayableTotal: unknown;
  paymentStatus: string;
  receiptStatus: string;
  reminded: number;
  rows: ApiBody;
  stale: number;
  status: string;
  token: string;
  [key: string]: unknown;
}
interface N {
  action: string;
  cancel: NCancel;
  data: NData;
  details: NDetails;
  hoursOverdue: number;
  id: string;
  nameAr: string;
  resourceId: string;
  staleReminderCount: number;
}
interface NCancel {
  by: string;
  reason: string;
}
interface NData {
  actionKind: string;
  orderId: string;
}
interface NDetails {
  reason: string;
}
function asArray(value: ApiBody): N[];
function asArray<Item>(value: Item[]): Item[];
function asArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('expected an array response');
  return value as unknown[];
}
interface PgClient {
  connect(): Promise<void>;
  query(text: string, params: unknown[]): Promise<{ rowCount: number | null }>;
  end(): Promise<void>;
}
type PgClientCtor = new (config: {
  host: string;
  port: number;
  user: string;
  database: string;
}) => PgClient;
const BASE = process.env.API_BASE || 'http://localhost:3317';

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

async function seedLogin(phone: string, password: string): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password,
  });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token;
}

// «مطعم الشيف» owner (documented demo owner 01000000001).
const vendorToken = () => seedLogin('01000000001', seedPassword());

let phoneSeq = 0;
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
  return { id: body.id, token: v.body.token };
}

async function seededRestaurant() {
  const vendors = await get('/vendors');
  expect(vendors.status).toBe(200);
  const vendor = asArray(vendors.body).find((v) =>
    v.nameAr.includes('مطعم الشيف'),
  )!;
  expect(vendor).toBeTruthy();
  const prods = await get(`/vendors/${vendor.id}/products`);
  expect(prods.status).toBe(200);
  const product = asArray(prods.body).find((p) => p.nameAr.includes('فراخ'))!;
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
  return body;
}

async function backdateOrder(orderId: string, days: number) {
  const { Client } = (await import('pg')) as unknown as {
    Client: PgClientCtor;
  };
  const client = new Client({
    host: process.env.E2E_DB_HOST || '127.0.0.1',
    port: Number(process.env.E2E_DB_PORT || '5531'),
    user: process.env.E2E_DB_USER || 'diarbnegm',
    database: process.env.E2E_DB_NAME || 'diarbnegm_staleorders',
  });
  await client.connect();
  try {
    const r = await client.query(
      'UPDATE orders SET "createdAt" = NOW() - ($1 || \' days\')::interval WHERE id = $2',
      [String(days), orderId],
    );
    expect(r.rowCount).toBe(1);
  } finally {
    await client.end();
  }
}

async function backdateReminder(orderId: string, hours: number) {
  const { Client } = (await import('pg')) as unknown as {
    Client: PgClientCtor;
  };
  const client = new Client({
    host: process.env.E2E_DB_HOST || '127.0.0.1',
    port: Number(process.env.E2E_DB_PORT || '5531'),
    user: process.env.E2E_DB_USER || 'diarbnegm',
    database: process.env.E2E_DB_NAME || 'diarbnegm_staleorders',
  });
  await client.connect();
  try {
    const r = await client.query(
      'UPDATE orders SET "staleRemindedAt" = NOW() - ($1 || \' hours\')::interval WHERE id = $2',
      [String(hours), orderId],
    );
    expect(r.rowCount).toBe(1);
  } finally {
    await client.end();
  }
}

// Ahmed 2026-12-09 — محاكاة حالة الدفع بالتقسيم: طلب اتسلّم (اتنفذ)
// ولسه باقي عليه مبلغ (paymentStatus يفضل بانتظار التأكيد).
async function setOrderStatus(orderId: string, status: string) {
  const { Client } = (await import('pg')) as unknown as {
    Client: PgClientCtor;
  };
  const client = new Client({
    host: process.env.E2E_DB_HOST || '127.0.0.1',
    port: Number(process.env.E2E_DB_PORT || '5531'),
    user: process.env.E2E_DB_USER || 'diarbnegm',
    database: process.env.E2E_DB_NAME || 'diarbnegm_staleorders',
  });
  await client.connect();
  try {
    const r = await client.query(
      'UPDATE orders SET status = $1 WHERE id = $2',
      [status, orderId],
    );
    expect(r.rowCount).toBe(1);
  } finally {
    await client.end();
  }
}

async function sweep(admin: string) {
  const { status, body } = await req(
    'POST',
    '/orders/admin/run-stale-order-sweep',
    admin,
    {},
  );
  expect([200, 201]).toContain(status);
  return body;
}

async function bell(token: string) {
  const r = await req('GET', '/notifications?limit=100', token);
  expect(r.status).toBe(200);
  return asArray(r.body);
}

async function staleList(token: string) {
  return req('GET', '/orders/stale', token);
}

async function createRole(token: string, name: string, permissions: string[]) {
  const { status, body } = await req('POST', '/admin/roles', token, {
    name,
    permissions,
    description: 'stale-orders e2e role',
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

describe('stale orders — الطلبات المتأخرة بدون دفع (Ahmed 2026-12-09)', () => {
  jest.setTimeout(120000);
  let admin = '';
  let vTok = '';
  let customer: { id: string; token: string };
  let staff: { id: string; token: string };
  let plain: { id: string; token: string };
  let restaurant!: { vendor: N; product: N };
  let orderA!: ApiBody;

  beforeAll(async () => {
    admin = await ownerToken();
    vTok = await vendorToken();
    customer = await freshCustomer();
    staff = await freshCustomer();
    plain = await freshCustomer();
    restaurant = await seededRestaurant();
    // Staff with the new owner-granted permission only (+ the views a
    // working staffer needs: orders + his own bell — a custom role
    // replaces the base permissions, like F16).
    const role = await createRole(admin, `stale-cancel-${Date.now()}`, [
      'stale_orders.cancel',
      'orders.view',
      'notifications.view',
    ]);
    await assignRole(admin, staff.id, role.id);
  });

  it('fresh order is not stale; at +24h it is detected and all four parties are notified', async () => {
    orderA = await makeOrder(
      customer.token,
      restaurant.vendor.id,
      restaurant.product.id,
      'instapay',
    );
    expect(orderA.status).toBe('awaiting_payment_confirmation');
    // Fresh: the sweep finds nothing to remind.
    let out = await sweep(admin);
    expect(out.reminded).toBe(0);
    let list = await staleList(admin);
    expect(list.status).toBe(200);
    expect(asArray(list.body).map((o) => o.id)).not.toContain(orderA.id);
    // Backdate past the 24h line, then sweep.
    await backdateOrder(orderA.id, 2);
    out = await sweep(admin);
    expect(out.stale).toBe(1);
    expect(out.reminded).toBe(1);
    list = await staleList(admin);
    expect(list.status).toBe(200);
    const row = asArray(list.body).find((o) => o.id === orderA.id)!;
    expect(row).toBeTruthy();
    expect(row.staleReminderCount).toBe(1);
    expect(row.hoursOverdue).toBeGreaterThanOrEqual(24);
    // The vendor owner sees his own stale order; a plain customer
    // (no scope, no permission) is refused entirely.
    const vList = await staleList(vTok);
    expect(vList.status).toBe(200);
    expect(asArray(vList.body).map((o) => o.id)).toContain(orderA.id);
    expect((await staleList(plain.token)).status).toBe(403);
    // Four parties, one reminder each (data.actionKind pins it).
    const isReminder = (n: N) =>
      n.data?.orderId === orderA.id &&
      n.data?.actionKind === 'stale_order_reminder';
    expect(asArray(await bell(customer.token)).some(isReminder)).toBe(true);
    expect(asArray(await bell(vTok)).some(isReminder)).toBe(true);
    expect(asArray(await bell(admin)).some(isReminder)).toBe(true);
    expect(asArray(await bell(staff.token)).some(isReminder)).toBe(true);
    // The reminder is audit-logged.
    const log = await req('GET', '/admin/audit-log', admin);
    expect(log.status).toBe(200);
    const rows = log.body.rows ?? log.body;
    expect(
      asArray(rows).some(
        (r) =>
          r.action === 'order.stale_reminder' && r.resourceId === orderA.id,
      ),
    ).toBe(true);
  });

  it('no second reminder inside 6h; a second reminder fires after 6h', async () => {
    let out = await sweep(admin);
    expect(out.reminded).toBe(0);
    await backdateReminder(orderA.id, 7);
    out = await sweep(admin);
    expect(out.reminded).toBe(1);
    const list = await staleList(admin);
    expect(list.status).toBe(200);
    const row = asArray(list.body).find((o) => o.id === orderA.id)!;
    expect(row.staleReminderCount).toBe(2);
  });

  it('cancel without the permission is 403; cancel without a reason is 400', async () => {
    expect(
      (
        await req('POST', `/orders/${orderA.id}/cancel-stale`, plain.token, {
          reason: 'مش مهم',
        })
      ).status,
    ).toBe(403);
    expect(
      (await req('POST', `/orders/${orderA.id}/cancel-stale`, staff.token, {}))
        .status,
    ).toBe(400);
    expect(
      (
        await req('POST', `/orders/${orderA.id}/cancel-stale`, staff.token, {
          reason: '   ',
        })
      ).status,
    ).toBe(400);
    // The order is still stale after the refused attempts.
    const list = await staleList(admin);
    expect(asArray(list.body).map((o) => o.id)).toContain(orderA.id);
  });

  it('authorized cancel stops all reminders and is audit-logged', async () => {
    const { status, body } = await req(
      'POST',
      `/orders/${orderA.id}/cancel-stale`,
      staff.token,
      { reason: 'العميل مش بيرد والطلب مش مهم للتاجر' },
    );
    expect([200, 201]).toContain(status);
    expect(body.status).toBe('cancelled');
    const out = await sweep(admin);
    expect(out.stale).toBe(0);
    expect(out.reminded).toBe(0);
    const list = await staleList(admin);
    expect(asArray(list.body).map((o) => o.id)).not.toContain(orderA.id);
    const log = await req('GET', '/admin/audit-log', admin);
    expect(log.status).toBe(200);
    const rows = log.body.rows ?? log.body;
    const row = asArray(rows).find(
      (r) => r.action === 'order.stale_cancelled' && r.resourceId === orderA.id,
    )!;
    expect(row).toBeTruthy();
    expect(row.details?.reason).toBe('العميل مش بيرد والطلب مش مهم للتاجر');

    // Ahmed 2026-12-09 — الإلغاء يلغي الطلب كامل، ويتكتب جنبه مين
    // اللي لغاه والسبب ايه: تفاصيل الطلب تحمل cancelledBy/Name
    // والسبب، و«طلباتي» تحمل نفس المعلومة في cancel.by.
    const got = await req('GET', `/orders/${orderA.id}`, admin);
    expect(got.status).toBe(200);
    expect(got.body.cancelledBy).toBe(staff.id);
    expect(got.body.cancelledByName).toBe('R واحد واحد test user عام');
    expect(got.body.cancelReason).toBe('العميل مش بيرد والطلب مش مهم للتاجر');
    expect(got.body.cancelledAt).toBeTruthy();
    const mine = await req('GET', '/my-orders', customer.token);
    expect(mine.status).toBe(200);
    const mineRow = asArray(mine.body).find((o) => o.id === orderA.id)!;
    expect(mineRow).toBeTruthy();
    expect(mineRow.cancel?.by).toBe('R واحد واحد test user عام');
    expect(mineRow.cancel?.reason).toBe('العميل مش بيرد والطلب مش مهم للتاجر');
  });

  it('a delivered order with an unpaid balance is never stale (executed — Ahmed: not executed, not cancelled)', async () => {
    const o = await makeOrder(
      customer.token,
      restaurant.vendor.id,
      restaurant.product.id,
      'instapay',
    );
    await backdateOrder(o.id, 2);
    await setOrderStatus(o.id, 'delivered');
    const out = await sweep(admin);
    expect(out.reminded).toBe(0);
    const list = await staleList(admin);
    expect(asArray(list.body).map((x) => x.id)).not.toContain(o.id);
  });

  it('COD and pending-receipt orders are never stale; a fresh order is never reminded', async () => {
    const fresh = await makeOrder(
      customer.token,
      restaurant.vendor.id,
      restaurant.product.id,
      'instapay',
    );
    const cod = await makeOrder(
      customer.token,
      restaurant.vendor.id,
      restaurant.product.id,
      'cash_on_delivery',
    );
    expect(cod.paymentStatus).toBe('pending_cod');
    const withReceipt = await makeOrder(
      customer.token,
      restaurant.vendor.id,
      restaurant.product.id,
      'instapay',
    );
    const sub = await req(
      'POST',
      `/orders/${withReceipt.id}/receipt`,
      customer.token,
      {
        method: 'instapay',
        receiptNumber: `STALE-${Date.now()}`,
        amount: Number(withReceipt.onlinePayableTotal),
      },
    );
    expect([200, 201]).toContain(sub.status);
    expect(sub.body.receiptStatus).toBe('pending');
    // Age the COD and receipt orders past the 24h line.
    await backdateOrder(cod.id, 2);
    await backdateOrder(withReceipt.id, 2);
    const out = await sweep(admin);
    expect(out.reminded).toBe(0);
    const list = await staleList(admin);
    expect(list.status).toBe(200);
    const ids = asArray(list.body).map((o) => o.id);
    expect(ids).not.toContain(fresh.id);
    expect(ids).not.toContain(cod.id);
    expect(ids).not.toContain(withReceipt.id);
    // No reminder reached any bell for the excluded orders.
    const isReminderFor = (id: string) => (n: N) =>
      n.data?.orderId === id && n.data?.actionKind === 'stale_order_reminder';
    const cbell = await bell(customer.token);
    expect(asArray(cbell).some(isReminderFor(cod.id))).toBe(false);
    expect(asArray(cbell).some(isReminderFor(withReceipt.id))).toBe(false);
    expect(asArray(cbell).some(isReminderFor(fresh.id))).toBe(false);
    // A non-stale order cannot be cancelled from the stale endpoint.
    expect(
      (
        await req('POST', `/orders/${fresh.id}/cancel-stale`, staff.token, {
          reason: 'مش متأخر',
        })
      ).status,
    ).toBe(400);
  });
});
