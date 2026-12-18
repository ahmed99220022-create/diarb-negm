// Round-2 audit B-1 — vendor team members (spec §27 item 8: staff log in
// with their OWN account linked to the vendor, passwords never shared).
// Real HTTP against $API_BASE (default http://localhost:3000), seeded DB.
// OWNER_PASSWORD + SEED_DEFAULT_PASSWORD env.
//
// Before the fix no authorization check read vendor_team_members at all:
// a receptionist with orders.view got 403 'Not your order' on his own
// vendor's orders and an empty GET /orders list — even with a normal
// (non-temp) password and even after changing a temp password (the
// temp-password guard 403 'Password change required' is a real but
// separate mechanism). The fix wires team rows into the commerce
// read/act helpers + a vendor-scoped fallback in PermissionsGuard.
// فكرة 1 (أحمد 2026-12-10): تأكيد/رفض الإيصال صلاحية موظف صريحة
// يمنحها التاجر (orders.confirm_payment) — بيها يأكّد، ومن غيرها
// 403 'Only the vendor can confirm receipt'.
import { lettersOnlyName } from './letters-name';
interface ApiBody {
  changed: boolean;
  code: unknown;
  id: string;
  mustChangePassword: boolean;
  paymentStatus: string;
  refundAmount: unknown;
  status: string;
  tempPassword: string;
  token: string;
  [key: string]: unknown;
}
type Cats = Record<string, unknown>;
interface ApiBodyItem {
  id: string;
  permissions: string;
  slug: string;
  userId: string;
}
function asArray(value: ApiBody): ApiBodyItem[];
function asArray<Item>(value: Item[]): Item[];
function asArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('expected an array response');
  return value as unknown[];
}

const BASE = process.env.API_BASE || 'http://localhost:3000';
jest.setTimeout(30000);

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

function seedPassword(): string {
  const pw = process.env.SEED_DEFAULT_PASSWORD;
  if (!pw) throw new Error('SEED_DEFAULT_PASSWORD env var is required');
  return pw;
}

async function loginAs(phone: string): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password: seedPassword(),
  });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token;
}

async function ownerToken(): Promise<string> {
  const ownerPassword = process.env.OWNER_PASSWORD;
  if (!ownerPassword) throw new Error('OWNER_PASSWORD env var is required');
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone: '01000000000',
    password: ownerPassword,
  });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token;
}

let SEQ = 0;
async function freshUser(): Promise<{
  phone: string;
  id: string;
  token: string;
  name: string;
}> {
  SEQ += 1;
  const phone = `015${String(Date.now() % 1000).padStart(3, '0')}${String(SEQ).padStart(5, '0')}`;
  const name = lettersOnlyName(`موظف فريق أ2 ${SEQ} تدقيق`);
  const r = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: name,
  });
  expect(r.status).toBe(201);
  expect(r.body.code).toBeTruthy();
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: r.body.code,
  });
  expect([200, 201]).toContain(v.status);
  expect(v.body.token).toBeTruthy();
  return { phone, id: r.body.id, token: v.body.token, name };
}

async function makeVendor(
  ownerUser: { token: string },
  name: string,
  cats: Cats,
): Promise<{ id: string; productId: string }> {
  const v = await req('POST', '/vendors', ownerUser.token, {
    nameAr: name,
    categoryId: cats.pharmacies,
    phone: '01000000003',
    city: 'ديرب نجم',
    area: 'وسط البلد',
    lat: 30.751545,
    lng: 31.457491,
    paymentDetails: {
      wallets: { vodafone: '01044444444' },
      walletNames: { vodafone: name },
      instapay: 'audit-teamfix@instapay',
      instapayName: name,
    },
  });
  expect([200, 201]).toContain(v.status);
  const vid = v.body.id;
  expect(vid).toBeTruthy();
  const admin = await ownerToken();
  const ap = await req('POST', `/vendors/${vid}/approve`, admin, {
    categoryId: cats.pharmacies,
    revenueModel: 'subscription',
    amountMonthly: 300,
    commissionPercent: 0,
  });
  expect([200, 201]).toContain(ap.status);
  const sub = await req(
    'POST',
    `/subscriptions/vendor/${vid}/submit-receipt`,
    ownerUser.token,
    {
      method: 'instapay',
      receiptNumber: `A2B1-SUB-${vid.slice(0, 8)}`,
      amount: 300,
    },
  );
  expect([200, 201]).toContain(sub.status);
  const cf = await req(
    'POST',
    `/subscriptions/receipts/${sub.body.id}/confirm`,
    admin,
    { reason: 'تحقق' },
  );
  expect([200, 201]).toContain(cf.status);
  const p = await req('POST', `/vendors/${vid}/products`, ownerUser.token, {
    description: 'وصف منتج اختبار',
    nameAr: 'فيتامين سي فريق',
    categoryId: cats.pharmacies,
    price: 60,
    stock: 20,
    kind: 'product',
  });
  expect([200, 201]).toContain(p.status);
  expect(p.body.id).toBeTruthy();
  return { id: vid, productId: p.body.id };
}

/** فكرة 2 (أحمد 2026-12-10): مفيش إضافة لفريق من غير قبول العميل —
 *  الإضافة دعوة معلّقة والقبول وحده يفعّل العضوية. */
async function addMember(
  ownerToken: string,
  vendorId: string,
  member: { id: string; token: string; name: string; phone: string },
  role: string,
  permissions: string[],
) {
  // فكرة 1: الدعوة بالاسم + الموبايل بس — مسار userId اتقفل.
  const inv = await req('POST', `/vendors/${vendorId}/team`, ownerToken, {
    name: member.name,
    phone: member.phone,
    role,
    permissions,
  });
  expect([200, 201]).toContain(inv.status);
  expect(inv.body.status).toBe('pending');
  const acc = await req(
    'POST',
    `/team-invitations/${inv.body.id}/accept`,
    member.token,
    {},
  );
  expect([200, 201]).toContain(acc.status);
  const team = await req('GET', `/vendors/${vendorId}/team`, ownerToken);
  const row = (asArray(team.body) ?? []).find((m) => m.userId === member.id)!;
  expect(row).toBeTruthy();
  return row;
}

describe('vendor team permissions — B-1 (round-2 audit fix)', () => {
  let admin: string;
  let customer: string;
  let cats!: Cats;
  let vendorA: { id: string; productId: string };
  let vendorB: { id: string; productId: string };
  let ownerA: { phone: string; id: string; token: string; name: string };
  let orderA!: ApiBody;
  let orderB!: ApiBody;
  let m1: { phone: string; id: string; token: string; name: string };
  let m1RowId: string;

  beforeAll(async () => {
    admin = await ownerToken();
    customer = await loginAs('01000000003');
    const c = await req('GET', '/categories', customer);
    expect(c.status).toBe(200);
    cats = Object.fromEntries(asArray(c.body).map((x) => [x.slug, x.id]));
    expect(cats.pharmacies).toBeTruthy();
    ownerA = await freshUser();
    const ownerB = await freshUser();
    vendorA = await makeVendor(ownerA, 'صيدلية فريق إصلاح أ2', cats);
    vendorB = await makeVendor(ownerB, 'صيدلية فريق إصلاح ب2', cats);
    const o1 = await req('POST', '/orders', customer, {
      vendorId: vendorA.id,
      items: [{ productId: vendorA.productId, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'instapay',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(o1.status);
    orderA = o1.body;
    const o2 = await req('POST', '/orders', customer, {
      vendorId: vendorB.id,
      items: [{ productId: vendorB.productId, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'instapay',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(o2.status);
    orderB = o2.body;
    // view-only member on vendor A
    m1 = await freshUser();
    const tm = await addMember(ownerA.token, vendorA.id, m1, 'receptionist', [
      'orders.view',
    ]);
    m1RowId = tm.id;
    expect(m1RowId).toBeTruthy();
  });

  it('T1 — view-only team member reads his vendor order (200) and sees it in GET /orders', async () => {
    const one = await req('GET', `/orders/${orderA.id}`, m1.token);
    expect(one.status).toBe(200);
    expect(one.body.id).toBe(orderA.id);
    const lst = await req('GET', '/orders', m1.token);
    expect(lst.status).toBe(200);
    expect((asArray(lst.body) ?? []).some((o) => o.id === orderA.id)).toBe(
      true,
    );
  });

  it('T2 — view-only member still cannot create a product (403)', async () => {
    const p = await req('POST', `/vendors/${vendorA.id}/products`, m1.token, {
      description: 'وصف منتج اختبار',
      nameAr: 'x',
      categoryId: cats.pharmacies,
      price: 1,
    });
    expect(p.status).toBe(403);
  });

  it('T3 — no-permission member: 403 on the order, absent from the list', async () => {
    const m2 = await freshUser();
    await addMember(ownerA.token, vendorA.id, m2, 'staff', []);
    const one = await req('GET', `/orders/${orderA.id}`, m2.token);
    expect(one.status).toBe(403);
    const lst = await req('GET', '/orders', m2.token);
    expect(lst.status).toBe(200);
    expect((asArray(lst.body) ?? []).some((o) => o.id === orderA.id)).toBe(
      false,
    );
  });

  it('T4 — member of vendor A cannot read vendor B order (403, absent)', async () => {
    const one = await req('GET', `/orders/${orderB.id}`, m1.token);
    expect(one.status).toBe(403);
    const lst = await req('GET', '/orders', m1.token);
    expect(lst.status).toBe(200);
    expect((asArray(lst.body) ?? []).some((o) => o.id === orderB.id)).toBe(
      false,
    );
  });

  it('T5 — temp-password member: guard 403 first, reads after changing the password', async () => {
    const m3 = await freshUser();
    const rst = await req(
      'POST',
      `/admin/users/${m3.id}/reset-password`,
      admin,
      {},
    );
    expect([200, 201]).toContain(rst.status);
    const temp = rst.body.tempPassword;
    expect(temp).toBeTruthy();
    expect(rst.body.mustChangePassword).toBe(true);
    const l0 = await req('POST', '/auth/login', undefined, {
      phone: m3.phone,
      password: temp,
    });
    expect([200, 201]).toContain(l0.status);
    const tempToken = l0.body.token;
    const inv = await req('POST', `/vendors/${vendorA.id}/team`, ownerA.token, {
      name: m3.name,
      phone: m3.phone,
      role: 'receptionist',
      permissions: ['orders.view'],
    });
    expect([200, 201]).toContain(inv.status);
    expect(inv.body.status).toBe('pending');
    const blocked = await req('GET', `/orders/${orderA.id}`, tempToken);
    expect(blocked.status).toBe(403);
    expect(JSON.stringify(blocked.body)).toContain(
      'لازم تغيّر كلمة المرور المؤقتة',
    );
    const ch = await req('POST', '/auth/change-password', tempToken, {
      currentPassword: temp,
      newPassword: 'ChangedPass2026!',
    });
    expect([200, 201]).toContain(ch.status);
    expect(ch.body.changed).toBe(true);
    const l2 = await req('POST', '/auth/login', undefined, {
      phone: m3.phone,
      password: 'ChangedPass2026!',
    });
    expect([200, 201]).toContain(l2.status);
    const acc = await req(
      'POST',
      `/team-invitations/${inv.body.id}/accept`,
      l2.body.token,
      {},
    );
    expect([200, 201]).toContain(acc.status);
    const one = await req('GET', `/orders/${orderA.id}`, l2.body.token);
    expect(one.status).toBe(200);
  });

  it('T6 — receipt confirm is an explicit team permission: without it 403, with it the member confirms', async () => {
    const m4 = await freshUser();
    await addMember(ownerA.token, vendorA.id, m4, 'receptionist', [
      'orders.view',
      'orders.confirm_payment',
    ]);
    const o = await req('POST', '/orders', customer, {
      vendorId: vendorA.id,
      items: [{ productId: vendorA.productId, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'instapay',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(o.status);
    const rc = await req('POST', `/orders/${o.body.id}/receipt`, customer, {
      method: 'instapay',
      receiptNumber: `A2B1-RC-${o.body.id.slice(0, 8)}`,
      amount: 60,
    });
    expect([200, 201]).toContain(rc.status);
    const one = await req('GET', `/orders/${o.body.id}`, m4.token);
    expect(one.status).toBe(200);
    // m1 عنده orders.view بس (بلا صلاحية إيصالات صريحة) → 403
    const cfNo = await req(
      'POST',
      `/orders/${o.body.id}/confirm-payment`,
      m1.token,
      {},
    );
    expect(cfNo.status).toBe(403);
    // m4 معاه orders.confirm_payment صراحةً → يأكّد بنفسه
    const cf = await req(
      'POST',
      `/orders/${o.body.id}/confirm-payment`,
      m4.token,
      {},
    );
    expect([200, 201]).toContain(cf.status);
    expect(cf.body.status).toBe('confirmed');
  });

  it('T8 — refunds.execute IS team-grantable (Ahmed any-permission): member refunds own activity only, platform admin refunds separately', async () => {
    // Ahmed 2026-12-15: «كل تاجر يقدر يدي اي صلاحيات لاي موظف عنده»
    // — refunds.execute is grantable to a vendor's own employee,
    // scoped to that activity (guard resolves the order's vendor;
    // cross-activity stays 403). Platform admin refund is separate.
    const m5 = await freshUser();
    const inv = await req('POST', `/vendors/${vendorA.id}/team`, ownerA.token, {
      name: m5.name,
      phone: m5.phone,
      role: 'receptionist',
      permissions: ['orders.view', 'refunds.execute'],
    });
    expect([200, 201]).toContain(inv.status);
    expect(inv.body.status).toBe('pending');
    const acc = await req(
      'POST',
      `/team-invitations/${inv.body.id}/accept`,
      m5.token,
      {},
    );
    expect([200, 201]).toContain(acc.status);
    const team = await req('GET', `/vendors/${vendorA.id}/team`, ownerA.token);
    const row = (asArray(team.body) ?? []).find((m) => m.userId === m5.id)!;
    expect(row).toBeTruthy();
    expect(row.permissions).toContain('refunds.execute');

    async function paidOrderA(tag: string) {
      const o = await req('POST', '/orders', customer, {
        vendorId: vendorA.id,
        items: [{ productId: vendorA.productId, quantity: 1 }],
        deliveryType: 'delivery',
        paymentMethod: 'instapay',
        place: 'ديرب نجم',
        // First refund credits the customer wallet; opt out so the
        // second order still owes the full 60 online.
        useWalletCredit: false,
      });
      expect([200, 201]).toContain(o.status);
      const rc = await req('POST', `/orders/${o.body.id}/receipt`, customer, {
        method: 'instapay',
        receiptNumber: `A2B1-${tag}-${o.body.id.slice(0, 8)}`,
        amount: 60,
      });
      expect([200, 201]).toContain(rc.status);
      const cf = await req(
        'POST',
        `/orders/${o.body.id}/confirm-payment`,
        ownerA.token,
        {},
      );
      expect([200, 201]).toContain(cf.status);
      return o.body.id;
    }

    // Member scoped refund works on his own activity's paid order.
    const oid1 = await paidOrderA('RF1');
    const one = await req('GET', `/orders/${oid1}`, m5.token);
    expect(one.status).toBe(200);
    const rf = await req('POST', `/orders/${oid1}/refund`, m5.token, {
      amount: 60,
      reason: 'استرداد موظف النشاط',
    });
    expect([200, 201]).toContain(rf.status);
    expect(Number(rf.body.refundAmount)).toBe(60);
    expect(rf.body.paymentStatus).toBe('refunded');

    // Scope: same member cannot refund another vendor's order.
    const cross = await req('POST', `/orders/${orderB.id}/refund`, m5.token, {
      amount: 60,
    });
    expect(cross.status).toBe(403);

    // Ungranted member (m1 orders.view only) still 403; platform
    // admin refunds that same order separately.
    const oid2 = await paidOrderA('RF2');
    const noGrant = await req('POST', `/orders/${oid2}/refund`, m1.token, {
      amount: 60,
    });
    expect(noGrant.status).toBe(403);
    const adminRf = await req('POST', `/orders/${oid2}/refund`, admin, {
      amount: 60,
      reason: 'استرداد إدارة المنصة',
    });
    expect([200, 201]).toContain(adminRf.status);
    expect(Number(adminRf.body.refundAmount)).toBe(60);
  });

  it('T7 — deactivated member loses access (403 + absent from list)', async () => {
    const upd = await req(
      'PATCH',
      `/vendors/${vendorA.id}/team/${m1RowId}`,
      ownerA.token,
      { status: 'inactive' },
    );
    expect([200, 201]).toContain(upd.status);
    const one = await req('GET', `/orders/${orderA.id}`, m1.token);
    expect(one.status).toBe(403);
    const lst = await req('GET', '/orders', m1.token);
    expect(lst.status).toBe(200);
    expect((asArray(lst.body) ?? []).some((o) => o.id === orderA.id)).toBe(
      false,
    );
  });
});
