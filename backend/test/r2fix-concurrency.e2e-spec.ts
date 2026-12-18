// R2 fix F2 — concurrency regression (R2-D201 + R2-OBS-DOUBLE-SUBMIT).
// E2E over HTTP against $API_BASE with a fresh seeded DB; fresh
// vendors/users so seed state (day-8 suspension etc.) never leaks in.
//
// R2-D201: concurrent invitation responses are atomic — exactly one
// pending→accepted/rejected/cancelled transition wins, the rest get a
// clear Arabic 409 (never 500, never a second success), with exactly
// one team membership and one acceptance notification. Covers the
// employee invitation AND the delivery-company courier invitation
// (same shared respondInvitation path), plus accept-vs-cancel race.
//
// R2-OBS-DOUBLE-SUBMIT: concurrent submits of the same purchase
// intent (same idempotencyKey, delivery or pickup; or same
// deliveryGroupId without a key) create exactly ONE order and replay
// it to every caller — one stock decrement, one vendor notification.
// Different keys are genuinely different orders (two legitimate
// consecutive orders are never blocked); reusing a key for another
// vendor is a 409; a malformed key is a 400. Open requests share the
// same contract.
import { lettersOnlyName } from './letters-name';

// Typed view of the JSON this spec reads back from the API: every
// field the assertions below touch, with the type they rely on.
type ApiBody = {
  [key: string]: unknown;
  body: ApiBody;
  code: string;
  courier: ApiBody;
  data: ApiBody;
  id: string;
  invitationId: string;
  items: ApiBody[];
  length: number;
  message: string;
  name: string;
  orderId: string;
  phone: string;
  role: string;
  size: number;
  slug: string;
  status: string;
  stock: number;
  titleAr: string;
  token: string;
  userId: string;
};
// A locally built actor (fresh user/customer): identity fields are
// always present, the rest of the API shape is not.
type ApiEntity = Partial<ApiBody> &
  Pick<ApiBody, 'id' | 'token' | 'phone' | 'name'>;

// find() can miss: fail loudly here instead of dereferencing undefined
// later (the specs assert these rows exist right after looking them up).
const must = <T>(value: T | undefined, label = 'expected row'): T => {
  if (value === undefined) throw new Error(`missing ${label}`);
  return value;
};
const BASE = process.env.API_BASE || 'http://localhost:3000';
jest.setTimeout(120000);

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
let seq = 0;
const freshPhone = () => `010${String(Date.now()).slice(-8, -1)}${seq++ % 10}`;
const uniq = (base: string) => `${base} ${Date.now()}-${seq++}`;
async function ownerToken() {
  const r = await req('POST', '/auth/login', undefined, {
    phone: '01000000000',
    password: process.env.OWNER_PASSWORD,
  });
  expect([200, 201]).toContain(r.status);
  return r.body.token;
}
async function freshUser(name: string) {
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
    id: r.body.id,
    phone,
    token: v.body.token,
    name,
  };
}
async function bell(token: string): Promise<ApiBody[]> {
  const r = await req('GET', '/notifications?limit=100', token);
  expect(r.status).toBe(200);
  return Array.isArray(r.body) ? r.body : (r.body.items ?? []);
}
const msgOf = (r: { body: ApiBody }) => String(r.body?.message ?? '');

describe('R2 F2 concurrency — invitation atomicity + order idempotency', () => {
  let admin = '';
  const cats: Record<string, string> = {};
  let shopOwner: ApiEntity;
  let shop: ApiBody;
  let product: ApiBody;
  let companyOwner: ApiEntity;
  let companyVendor: ApiBody;
  let customer: ApiEntity;

  async function makeVendor(
    owner: Pick<ApiBody, 'phone' | 'token'>,
    slug: string,
    name: string,
  ) {
    const join = await req('POST', '/vendors', owner.token, {
      nameAr: name,
      categoryId: cats[slug],
      phone: owner.phone,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(join.status);
    const ap = await req('POST', `/vendors/${join.body.id}/approve`, admin, {
      categoryId: cats[slug],
      revenueModel: 'subscription',
      amountMonthly: 0,
      commissionPercent: 0,
    });
    expect([200, 201]).toContain(ap.status);
    return join.body;
  }

  beforeAll(async () => {
    admin = await ownerToken();
    const catsRes = await req('GET', '/categories', admin);
    for (const c of catsRes.body as unknown as ApiBody[]) cats[c.slug] = c.id;
    shopOwner = await freshUser('صاحب نشاط اختبار التزامن الأول');
    shop = await makeVendor(
      shopOwner,
      'restaurants',
      uniq('مطعم اختبار التزامن'),
    );
    const p = await req(
      'POST',
      `/vendors/${shop.id}/products`,
      shopOwner.token,
      {
        description: 'وصف منتج اختبار التزامن',
        nameAr: uniq('منتج التزامن'),
        categoryId: cats['restaurants'],
        price: 50,
        stock: 100,
        kind: 'product',
      },
    );
    expect([200, 201]).toContain(p.status);
    product = p.body;
    companyOwner = await freshUser('صاحب شركة اختبار التزامن الأول');
    companyVendor = await makeVendor(
      companyOwner,
      'transport',
      uniq('شركة توصيل التزامن'),
    );
    customer = await freshUser('عميل اختبار التزامن الأول الثاني');
  });

  // ---------------------------------------------------------- R2-D201
  it('D201: 8 concurrent employee-invitation accepts — one wins, rest Arabic 409, one membership, one acceptance notification', async () => {
    const emp = await freshUser('موظف اختبار التزامن الأول الثاني');
    const inv = await req(
      'POST',
      `/vendors/${shop.id}/team-invitations`,
      shopOwner.token,
      {
        name: emp.name,
        phone: emp.phone,
        role: 'staff',
        permissions: [],
      },
    );
    expect([200, 201]).toContain(inv.status);
    expect(inv.body.status).toBe('pending');

    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        req('POST', `/team-invitations/${inv.body.id}/accept`, emp.token, {}),
      ),
    );
    const wins = results.filter((r) => [200, 201].includes(r.status));
    const losses = results.filter((r) => r.status === 409);
    expect(wins).toHaveLength(1);
    expect(wins[0].body.status).toBe('accepted');
    expect(losses).toHaveLength(7);
    for (const l of losses) {
      expect(msgOf(l)).toContain('مقبولة');
      expect(msgOf(l)).not.toContain('accepted');
    }
    expect(results.some((r) => r.status >= 500)).toBe(false);

    const team = await req('GET', `/vendors/${shop.id}/team`, shopOwner.token);
    expect(
      (team.body as unknown as ApiBody[]).filter((m) => m.userId === emp.id),
    ).toHaveLength(1);
    const ownerBell = await bell(shopOwner.token);
    expect(
      ownerBell.filter(
        (n) =>
          n.titleAr === 'قُبلت دعوة انضمام' &&
          n.data?.invitationId === inv.body.id,
      ),
    ).toHaveLength(1);
    const empBell = await bell(emp.token);
    // R4-D407: لا نسخة مرآة للمدعو الفاعل عند القبول.
    expect(
      empBell.filter(
        (n) =>
          n.titleAr === 'أُضفت إلى فريق نشاط' &&
          n.data?.invitationId === inv.body.id,
      ),
    ).toHaveLength(0);
    // A late sequential re-accept is the same clear 409.
    const again = await req(
      'POST',
      `/team-invitations/${inv.body.id}/accept`,
      emp.token,
      {},
    );
    expect(again.status).toBe(409);
    expect(msgOf(again)).toContain('مقبولة');
  });

  it('D201: 8 concurrent courier-invitation accepts — one wins, one courier record, one team row, one acceptance notification', async () => {
    const courierUser = await freshUser('مندوب اختبار التزامن الأول الثاني');
    const inv = await req(
      'POST',
      `/vendors/${companyVendor.id}/delivery-company/couriers`,
      companyOwner.token,
      {
        name: courierUser.name,
        phone: courierUser.phone,
        permissions: [],
      },
    );
    expect([200, 201]).toContain(inv.status);
    expect(inv.body.role).toBe('courier');

    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        req(
          'POST',
          `/team-invitations/${inv.body.id}/accept`,
          courierUser.token,
          {},
        ),
      ),
    );
    const wins = results.filter((r) => [200, 201].includes(r.status));
    expect(wins).toHaveLength(1);
    expect(wins[0].body.status).toBe('accepted');
    expect(wins[0].body.courier?.id).toBeTruthy();
    expect(results.filter((r) => r.status === 409)).toHaveLength(7);
    expect(results.some((r) => r.status >= 500)).toBe(false);

    const me = await req('GET', '/couriers/me', courierUser.token);
    expect(me.body.id).toBe(wins[0].body.courier.id);
    const team = await req(
      'GET',
      `/vendors/${companyVendor.id}/team`,
      companyOwner.token,
    );
    expect(
      (team.body as unknown as ApiBody[]).filter(
        (m) => m.userId === courierUser.id,
      ),
    ).toHaveLength(1);
    const ownerBell = await bell(companyOwner.token);
    expect(
      ownerBell.filter(
        (n) =>
          n.titleAr === 'قُبلت دعوة انضمام' &&
          n.data?.invitationId === inv.body.id,
      ),
    ).toHaveLength(1);
  });

  it('D201: concurrent rejects — one wins, rest Arabic 409, one rejection notification, no membership', async () => {
    const emp = await freshUser('رافض اختبار التزامن الأول الثاني');
    const inv = await req(
      'POST',
      `/vendors/${shop.id}/team-invitations`,
      shopOwner.token,
      {
        name: emp.name,
        phone: emp.phone,
        role: 'staff',
        permissions: [],
      },
    );
    expect([200, 201]).toContain(inv.status);
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        req('POST', `/team-invitations/${inv.body.id}/reject`, emp.token, {}),
      ),
    );
    expect(results.filter((r) => [200, 201].includes(r.status))).toHaveLength(
      1,
    );
    const losses = results.filter((r) => r.status === 409);
    expect(losses).toHaveLength(5);
    for (const l of losses) expect(msgOf(l)).toContain('مرفوضة');
    const team = await req('GET', `/vendors/${shop.id}/team`, shopOwner.token);
    expect(
      (team.body as unknown as ApiBody[]).some((m) => m.userId === emp.id),
    ).toBe(false);
    const ownerBell = await bell(shopOwner.token);
    expect(
      ownerBell.filter(
        (n) =>
          n.titleAr === 'رُفضت دعوة انضمام' &&
          n.data?.invitationId === inv.body.id,
      ),
    ).toHaveLength(1);
  });

  it('D201: accept-vs-cancel race — exactly one transition wins, loser gets Arabic 409', async () => {
    const emp = await freshUser('متسابق اختبار التزامن الأول الثاني');
    const inv = await req(
      'POST',
      `/vendors/${shop.id}/team-invitations`,
      shopOwner.token,
      {
        name: emp.name,
        phone: emp.phone,
        role: 'staff',
        permissions: [],
      },
    );
    expect([200, 201]).toContain(inv.status);
    const [accept, cancel] = await Promise.all([
      req('POST', `/team-invitations/${inv.body.id}/accept`, emp.token, {}),
      req(
        'DELETE',
        `/vendors/${shop.id}/team-invitations/${inv.body.id}`,
        shopOwner.token,
      ),
    ]);
    const statuses = [accept.status, cancel.status];
    expect(statuses.filter((st) => [200, 201].includes(st))).toHaveLength(1);
    expect(statuses.filter((st) => st === 409)).toHaveLength(1);
    const team = await req('GET', `/vendors/${shop.id}/team`, shopOwner.token);
    const member = (team.body as unknown as ApiBody[]).some(
      (m) => m.userId === emp.id,
    );
    // Membership exists iff the accept won.
    expect(member).toBe([200, 201].includes(accept.status));
  });

  // --------------------------------------------- R2-OBS-DOUBLE-SUBMIT
  const orderBody = (extra: Record<string, unknown> = {}) => ({
    vendorId: shop.id,
    items: [{ productId: product.id, quantity: 1 }],
    deliveryType: 'delivery',
    paymentMethod: 'cash_on_delivery',
    place: 'ديرب نجم',
    ...extra,
  });
  async function myOrderIds() {
    const r = await req('GET', '/orders?limit=200', customer.token);
    expect(r.status).toBe(200);
    return (r.body as unknown as ApiBody[]).map((o) => o.id);
  }
  async function productStock() {
    const r = await req('GET', `/vendors/${shop.id}/products`, admin);
    const row = must(
      (r.body as unknown as ApiBody[]).find((p) => p.id === product.id),
      'row',
    );
    return Number(row.stock);
  }

  it('OBS: 6 concurrent submits with the same idempotencyKey create ONE order, replayed to all', async () => {
    const key = `idem-r2-${Date.now()}-${seq++}`;
    const beforeIds = await myOrderIds();
    const stockBefore = await productStock();
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        req(
          'POST',
          '/orders',
          customer.token,
          orderBody({ idempotencyKey: key }),
        ),
      ),
    );
    for (const r of results) expect([200, 201]).toContain(r.status);
    const ids = new Set(results.map((r) => r.body.id));
    expect(ids.size).toBe(1);
    const afterIds = await myOrderIds();
    expect(afterIds.length).toBe(beforeIds.length + 1);
    expect(await productStock()).toBe(stockBefore - 1);
    const vendorBell = await bell(shopOwner.token);
    expect(
      vendorBell.filter(
        (n) => n.titleAr === 'طلب جديد' && n.data?.orderId === [...ids][0],
      ),
    ).toHaveLength(1);
    // Sequential replay (retry after a lost response) is the same order.
    const replay = await req(
      'POST',
      '/orders',
      customer.token,
      orderBody({ idempotencyKey: key }),
    );
    expect([200, 201]).toContain(replay.status);
    expect(replay.body.id).toBe([...ids][0]);
    expect((await myOrderIds()).length).toBe(afterIds.length);
  });

  it('OBS: pickup orders are covered too — concurrent same-key pickup submits create one order', async () => {
    const key = `idem-r2-pickup-${Date.now()}-${seq++}`;
    const before = (await myOrderIds()).length;
    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        req('POST', '/orders', customer.token, {
          vendorId: shop.id,
          items: [{ productId: product.id, quantity: 1 }],
          deliveryType: 'pickup',
          paymentMethod: 'cash_on_delivery',
          idempotencyKey: key,
        }),
      ),
    );
    for (const r of results) expect([200, 201]).toContain(r.status);
    expect(new Set(results.map((r) => r.body.id)).size).toBe(1);
    expect((await myOrderIds()).length).toBe(before + 1);
  });

  it('OBS: concurrent same deliveryGroupId without a key still creates one order (legacy client)', async () => {
    const gid = `dg-r2-${Date.now()}-${seq++}`;
    const before = (await myOrderIds()).length;
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        req(
          'POST',
          '/orders',
          customer.token,
          orderBody({ deliveryGroupId: gid }),
        ),
      ),
    );
    for (const r of results) expect([200, 201]).toContain(r.status);
    expect(new Set(results.map((r) => r.body.id)).size).toBe(1);
    expect((await myOrderIds()).length).toBe(before + 1);
  });

  it('OBS: different keys are genuinely different orders — legitimate consecutive orders are never blocked', async () => {
    const before = (await myOrderIds()).length;
    const a = await req(
      'POST',
      '/orders',
      customer.token,
      orderBody({ idempotencyKey: `idem-r2-a-${Date.now()}-${seq++}` }),
    );
    const b = await req(
      'POST',
      '/orders',
      customer.token,
      orderBody({ idempotencyKey: `idem-r2-b-${Date.now()}-${seq++}` }),
    );
    expect([200, 201]).toContain(a.status);
    expect([200, 201]).toContain(b.status);
    expect(a.body.id).not.toBe(b.body.id);
    expect((await myOrderIds()).length).toBe(before + 2);
  });

  it('OBS: key reuse for another vendor is Arabic 409; malformed key is Arabic 400; no order created', async () => {
    const key = `idem-r2-x-${Date.now()}-${seq++}`;
    const first = await req(
      'POST',
      '/orders',
      customer.token,
      orderBody({ idempotencyKey: key }),
    );
    expect([200, 201]).toContain(first.status);
    const otherOwner = await freshUser('صاحب نشاط آخر اختبار التزامن');
    const otherShop = await makeVendor(
      otherOwner,
      'restaurants',
      uniq('مطعم آخر التزامن'),
    );
    const op = await req(
      'POST',
      `/vendors/${otherShop.id}/products`,
      otherOwner.token,
      {
        description: 'وصف',
        nameAr: uniq('منتج آخر'),
        categoryId: cats['restaurants'],
        price: 10,
        stock: 10,
        kind: 'product',
      },
    );
    const before = (await myOrderIds()).length;
    const clash = await req('POST', '/orders', customer.token, {
      vendorId: otherShop.id,
      items: [{ productId: op.body.id, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'cash_on_delivery',
      place: 'ديرب نجم',
      idempotencyKey: key,
    });
    expect(clash.status).toBe(409);
    expect(msgOf(clash)).toContain('مفتاح عدم التكرار');
    const bad = await req(
      'POST',
      '/orders',
      customer.token,
      orderBody({ idempotencyKey: 'x' }),
    );
    expect(bad.status).toBe(400);
    expect(msgOf(bad)).toContain('مفتاح عدم التكرار');
    expect((await myOrderIds()).length).toBe(before);
  });

  it('OBS: replaying a cancelled order key returns the cancelled original; a new key orders fresh', async () => {
    const key = `idem-r2-c-${Date.now()}-${seq++}`;
    const first = await req(
      'POST',
      '/orders',
      customer.token,
      orderBody({ idempotencyKey: key }),
    );
    expect([200, 201]).toContain(first.status);
    const cancel = await req(
      'POST',
      `/orders/${first.body.id}/cancel`,
      customer.token,
      { reason: 'r2 concurrency probe' },
    );
    expect([200, 201]).toContain(cancel.status);
    const replay = await req(
      'POST',
      '/orders',
      customer.token,
      orderBody({ idempotencyKey: key }),
    );
    expect([200, 201]).toContain(replay.status);
    expect(replay.body.id).toBe(first.body.id);
    expect(replay.body.status).toBe('cancelled');
    const fresh = await req(
      'POST',
      '/orders',
      customer.token,
      orderBody({ idempotencyKey: `idem-r2-c2-${Date.now()}-${seq++}` }),
    );
    expect([200, 201]).toContain(fresh.status);
    expect(fresh.body.id).not.toBe(first.body.id);
  });

  it('OBS: concurrent open requests with the same key create one order', async () => {
    const key = `idem-r2-open-${Date.now()}-${seq++}`;
    const before = (await myOrderIds()).length;
    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        req('POST', '/orders/open-request', customer.token, {
          requestText: 'كيلو جبنة قريش وعيش بلدي',
          shopName: 'محل أبو أحمد',
          place: 'ديرب نجم',
          idempotencyKey: key,
        }),
      ),
    );
    for (const r of results) expect([200, 201]).toContain(r.status);
    expect(new Set(results.map((r) => r.body.id)).size).toBe(1);
    expect((await myOrderIds()).length).toBe(before + 1);
  });
});
