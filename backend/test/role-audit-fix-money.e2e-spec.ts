// Role-audit fix round — MONEY & DATA slice (F17, F18).
//
// Real HTTP against $API_BASE (default http://localhost:3000).
// The local API must be running with a seeded DB (SEED=true), exactly
// like app.e2e-spec.ts. No seed/reset calls here: every test creates
// its own fresh customer + orders, so it is safe to run alongside the
// other e2e specs.
//
// F17 — a confirmed delivery order creates a courier-pool task carrying
// the zone fee (15 EGP inside Diarb Negm) at creation; a confirmed
// pickup order creates NO task at all (it used to create a 0-fee task,
// which is where the audit's seven 0-fee pool tasks came from).
// F18 — a refund request stays listed (with its order-number snapshot
// and orderDeleted=true) after its order is hard-deleted by the owner.
const BASE = process.env.API_BASE || 'http://localhost:3000';

// Typed view of the JSON this spec reads over HTTP. parseApiBody
// validates every field the spec relies on (present fields must
// have the declared type; a mismatch fails the test loudly
// instead of flowing through as `any`), and returns the payload
// itself so array/object shape assertions stay honest.
interface ApiRow {
  [key: string]: unknown;
  cashOnDeliveryFee?: number | string;
  deliveryFee?: number | string;
  fee?: number | string;
  id?: string;
  items?: ApiRow[];
  nameAr?: string;
  orderDeleted?: boolean;
  orderId?: string | null;
  orderNumber?: string;
  requestNumber?: string;
  rows?: ApiRow[];
  status?: string;
}
interface ApiBody extends Array<ApiRow>, ApiRow {
  token?: string;
  code?: string;
}
const API_FIELD_KINDS: Record<string, string[]> = {
  boolean: ['orderDeleted'],
  nullableString: ['orderId'],
  numeric: ['cashOnDeliveryFee', 'deliveryFee', 'fee'],
  rows: ['items', 'rows'],
  string: [
    'code',
    'id',
    'nameAr',
    'orderNumber',
    'requestNumber',
    'status',
    'token',
  ],
};
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function checkApiRecord(record: Record<string, unknown>, top: boolean): void {
  for (const [kind, names] of Object.entries(API_FIELD_KINDS)) {
    for (const name of names) {
      if (!top && (name === 'token' || name === 'code')) continue;
      const value = record[name];
      if (value === undefined || kind === 'unknown') continue;
      const bad = (want: string): TypeError =>
        new TypeError(`API field ${name}: expected ${want}`);
      switch (kind) {
        case 'string':
          if (typeof value !== 'string') throw bad('string');
          break;
        case 'nullableString':
          if (value !== null && typeof value !== 'string')
            throw bad('string | null');
          break;
        case 'number':
          if (typeof value !== 'number') throw bad('number');
          break;
        case 'numeric':
          if (typeof value !== 'number' && typeof value !== 'string')
            throw bad('number | string');
          break;
        case 'nullableNumeric':
          if (
            value !== null &&
            typeof value !== 'number' &&
            typeof value !== 'string'
          )
            throw bad('number | string | null');
          break;
        case 'nullableNumber':
          if (value !== null && typeof value !== 'number')
            throw bad('number | null');
          break;
        case 'boolean':
          if (typeof value !== 'boolean') throw bad('boolean');
          break;
        case 'message':
          if (
            typeof value !== 'string' &&
            !(Array.isArray(value) && value.every((v) => typeof v === 'string'))
          )
            throw bad('string | string[]');
          break;
        case 'strings':
          if (
            !Array.isArray(value) ||
            !value.every((v) => typeof v === 'string')
          )
            throw bad('string[]');
          break;
        case 'rows':
          if (!Array.isArray(value)) throw bad('array');
          for (const row of value) {
            if (!isRecord(row)) throw bad('array of objects');
            checkApiRecord(row, false);
          }
          break;
        case 'record':
          if (value !== null) {
            if (!isRecord(value)) throw bad('object | null');
            checkApiRecord(value, false);
          }
          break;
        case 'sections':
          if (!isRecord(value)) throw bad('object');
          for (const v of Object.values(value))
            if (typeof v !== 'number') throw bad('Record<string, number>');
          break;
      }
    }
  }
}
function parseApiBody(value: unknown): ApiBody {
  if (Array.isArray(value)) {
    for (const row of value) {
      if (!isRecord(row)) throw new TypeError('API list row: expected object');
      checkApiRecord(row, false);
    }
    return value as ApiBody;
  }
  if (isRecord(value)) {
    checkApiRecord(value, true);
    return value as ApiBody;
  }
  return parseApiBody({});
}
function rowsOf(value: unknown): ApiRow[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function mustRow(row: ApiRow | undefined, label: string): ApiRow {
  if (!row) throw new Error(`expected API row not found: ${label}`);
  return row;
}

async function get(path: string) {
  const res = await fetch(BASE + path);
  const body: unknown = await res.json().catch(() => ({}));
  return { status: res.status, body: parseApiBody(body) };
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
  const body: unknown = await res.json().catch(() => ({}));
  return { status: res.status, body: parseApiBody(body) };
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
  return body.token as string;
}

function seedPassword(): string {
  const pw = process.env.SEED_DEFAULT_PASSWORD;
  if (!pw)
    throw new Error('SEED_DEFAULT_PASSWORD env var is required (R35 D-40)');
  return pw;
}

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
  return { id: body.id as string, token: v.body.token as string, phone };
}

async function seedLogin(phone: string, password: string): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password,
  });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token as string;
}
const vendorToken = () => seedLogin('01000000001', seedPassword());

async function seededRestaurant() {
  const vendors = await get('/vendors');
  expect(vendors.status).toBe(200);
  const vendor = mustRow(
    rowsOf(vendors.body).find((v) => (v.nameAr ?? '').includes('الشيف')),
    'seeded restaurant vendor',
  );
  expect(vendor).toBeTruthy();
  const prods = await get(`/vendors/${vendor.id}/products`);
  expect(prods.status).toBe(200);
  const product = mustRow(
    rowsOf(prods.body).find((p) => (p.nameAr ?? '').includes('فراخ')),
    'seeded chicken product',
  );
  expect(product).toBeTruthy();
  return { vendor, product };
}

async function makeOrder(
  token: string,
  vendorId: string,
  productId: string,
  deliveryType: string,
) {
  const { status, body } = await req('POST', '/orders', token, {
    vendorId,
    items: [{ productId, quantity: 1 }],
    deliveryType,
    paymentMethod: 'cash_on_delivery',
    ...(deliveryType === 'delivery' ? { place: 'ديرب نجم' } : {}),
  });
  expect([200, 201]).toContain(status);
  expect(body.id).toBeTruthy();
  expect(body.orderNumber).toBeTruthy();
  return body;
}

async function poolTasks(owner: string) {
  const { status, body } = await req('GET', '/deliveries/pool', owner);
  expect(status).toBe(200);
  const list = rowsOf(body).length
    ? rowsOf(body)
    : (body.items ?? body.rows ?? []);
  expect(Array.isArray(list)).toBe(true);
  return list;
}

describe('Role-audit fix round — F17 delivery fee / F18 refund survival', () => {
  it('F17(a): confirming a COD delivery order creates a pool task with fee 15', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const vTok = await vendorToken();
    const admin = await ownerToken();
    const order = await makeOrder(
      customer.token,
      vendor.id ?? '',
      product.id ?? '',
      'delivery',
    );
    // The zone fee is quoted at order creation (15 inside Diarb Negm).
    expect(Number(order.cashOnDeliveryFee ?? order.deliveryFee)).toBe(15);
    const conf = await req('PATCH', `/orders/${order.id}/status`, vTok, {
      status: 'confirmed',
    });
    expect([200, 201]).toContain(conf.status);
    const tasks = await poolTasks(admin);
    const mine = tasks.filter((t) => t.orderNumber === order.orderNumber);
    expect(mine.length).toBe(1);
    expect(Number(mine[0].fee)).toBe(15);
    expect(mine[0].status).toBe('pending');
  }, 30000);

  it('F17(b): confirming a COD pickup order creates NO delivery task', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const vTok = await vendorToken();
    const admin = await ownerToken();
    const order = await makeOrder(
      customer.token,
      vendor.id ?? '',
      product.id ?? '',
      'pickup',
    );
    expect(Number(order.cashOnDeliveryFee ?? order.deliveryFee)).toBe(0);
    const conf = await req('PATCH', `/orders/${order.id}/status`, vTok, {
      status: 'confirmed',
    });
    expect([200, 201]).toContain(conf.status);
    const tasks = await poolTasks(admin);
    const mine = tasks.filter((t) => t.orderNumber === order.orderNumber);
    expect(mine.length).toBe(0);
  }, 30000);

  it('F18: a refund stays listed (snapshot number + orderDeleted) after its order is deleted', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const admin = await ownerToken();
    const order = await makeOrder(
      customer.token,
      vendor.id ?? '',
      product.id ?? '',
      'delivery',
    );
    // Cancelling an unpaid COD order auto-creates a rejected 0-amount
    // refund request linked to it.
    const cancel = await req(
      'POST',
      `/orders/${order.id}/cancel`,
      customer.token,
      { reason: 'F18 regression probe' },
    );
    expect([200, 201]).toContain(cancel.status);
    const mineBefore = await req('GET', '/refunds/mine', customer.token);
    expect(mineBefore.status).toBe(200);
    const mineList = rowsOf(mineBefore.body).length
      ? rowsOf(mineBefore.body)
      : (mineBefore.body.items ?? []);
    const rf = mineList.find((r) => r.orderId === order.id);
    expect(rf).toBeTruthy();
    expect(rf?.orderNumber).toBe(order.orderNumber);
    expect(rf?.orderDeleted).toBe(false);
    // The owner hard-deletes the order (the audit's case: the refund
    // used to vanish with it).
    const del = await req('DELETE', `/orders/${order.id}`, admin);
    expect([200, 201]).toContain(del.status);
    const all = await req('GET', '/refunds', admin);
    expect(all.status).toBe(200);
    const allList = rowsOf(all.body).length
      ? rowsOf(all.body)
      : (all.body.items ?? []);
    const kept = allList.find((r) => r.requestNumber === rf?.requestNumber);
    expect(kept).toBeTruthy();
    expect(kept?.orderNumber).toBe(order.orderNumber);
    expect(kept?.orderDeleted).toBe(true);
    // The customer still sees it in their own list too.
    const mineAfter = await req('GET', '/refunds/mine', customer.token);
    expect(mineAfter.status).toBe(200);
    const mineAfterList = rowsOf(mineAfter.body).length
      ? rowsOf(mineAfter.body)
      : (mineAfter.body.items ?? []);
    expect(
      mineAfterList.some((r) => r.requestNumber === rf?.requestNumber),
    ).toBe(true);
  }, 30000);
});
