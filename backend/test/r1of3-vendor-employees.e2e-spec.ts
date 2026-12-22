// جولة 1/3 (2026-12-12) — فريق موظفي تاجر بصلاحيات متنوعة، e2e HTTP
// على $API_BASE بقاعدة مزروعة طازجة (بيئة اختبار فقط):
//   موظف1 قراءة فقط (orders/bookings/products/payments .view)
//   موظف2 محرر + إيصالات صريحة + vendor_team.manage (بلا حذف منتج)
//   موظف3 حد أدنى (products.view بس)
// يغطي: بحث اسم+موبايل (100٪/≥70٪ وصيغ +20)، دعوة/رفض/إلغاء/قبول،
// قراءة/تعديل حسب الصلاحية، موظف لا يمنح صلاحيات، تقارير كل موظف،
// إشعارات موظف+تاجر، إيصالات بصلاحية صريحة (طلب+حجز)، تعطيل،
// إزالة ترجع عميل + إعادة دعوة، موظف لا يحذف مديره/نشاطه،
// وتعديل دور الفريق لقيمة غير صالحة/مندوب عند نشاط غير شركة.
import { lettersOnlyName } from './letters-name';
type ApiRow = {
  [key: string]: unknown;
  _text: string;
  amount: number;
  approveBody: ApiRow;
  body: string;
  booking: ApiRow;
  code: string;
  company: ApiRow;
  courier: ApiRow;
  customer: ApiRow;
  doctor: ApiRow;
  e1: ApiRow;
  e2: ApiRow;
  e3: ApiRow;
  employee: ApiRow;
  entries: ApiRow[];
  etisalat: string;
  extras: ApiRow[];
  found: boolean;
  groupOrderIds: string[];
  id: string;
  items: ApiRow[];
  length: number;
  lines: ApiRow[];
  name: string | null;
  nameAr: string;
  orange: string;
  order: ApiRow;
  orderId: string;
  orderNumber: string;
  owed: number;
  owner: ApiRow;
  ownerId: string;
  ownerToken: string;
  patient: ApiRow;
  permissions: string[];
  phone: string;
  price: number;
  product: ApiRow;
  role: string;
  slug: string;
  st: number;
  st3: number;
  status: string;
  storageFailedPaths: string[];
  teamMemberships: ApiRow[];
  titleAr: string;
  token: string;
  totalPrice: number;
  user: ApiRow;
  userId: string;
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
function asStrings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((v): v is string => typeof v === 'string')
    : [];
}
function mustRow<T>(row: T | undefined): T {
  if (!row) throw new Error('expected API row to exist');
  return row;
}

const BASE = process.env.API_BASE || 'http://localhost:3000';
jest.setTimeout(180000);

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
  const text = await res.text();
  let body: ApiRow;
  try {
    body = JSON.parse(text) as ApiRow;
  } catch {
    body = { _text: text } as ApiRow;
  }
  return { status: res.status, body };
}
let seq = 0;
const freshPhone = () => `015${String(Date.now()).slice(-7)}${seq++ % 10}`;
async function freshCustomer(name: string): Promise<ApiRow> {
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
  } as ApiRow;
}
async function bell(token: string) {
  const r = await req('GET', '/notifications?limit=100', token);
  expect(r.status).toBe(200);
  return asRows(Array.isArray(r.body) ? asRows(r.body) : (r.body.items ?? []));
}
const titles = async (token: string) =>
  (await bell(token)).map((n) => n.titleAr);
const datePlus = (days: number) =>
  new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);

describe('r1of3 vendor employees (3 varied permissions)', () => {
  let admin = '';
  const cats: Record<string, string> = {};
  let owner: ApiRow;
  let vendor: ApiRow;
  let product: ApiRow;
  let otherOwner: ApiRow;
  let otherVendor: ApiRow;
  let customer: ApiRow;
  let e1: ApiRow;
  let e2: ApiRow;
  let e3: ApiRow;
  let cand: ApiRow;
  const rows: Record<string, ApiRow> = {};
  let order1: ApiRow;

  const E1 = ['orders.view', 'bookings.view', 'products.view', 'payments.view'];
  const E2 = [
    'orders.view',
    'orders.update_status',
    'orders.confirm_payment',
    'bookings.view',
    'bookings.confirm_payment',
    'bookings.cancel',
    'bookings.reschedule',
    'products.view',
    'products.create',
    'products.update',
    'payments.view',
    'refunds.view',
    'vendor_team.manage',
  ];
  const E3 = ['products.view'];

  async function makeVendor(o: ApiRow, name: string) {
    const join = await req('POST', '/vendors', o.token, {
      nameAr: name,
      categoryId: cats['pharmacies'],
      phone: o.phone,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
      paymentDetails: {
        wallets: { vodafone: '01044444444' },
        walletNames: { vodafone: name },
        instapay: 'r1of3@instapay',
        instapayName: name,
      },
    });
    expect([200, 201]).toContain(join.status);
    const ap = await req('POST', `/vendors/${join.body.id}/approve`, admin, {
      categoryId: cats['pharmacies'],
      revenueModel: 'subscription',
      amountMonthly: 0,
      commissionPercent: 0,
    });
    expect([200, 201]).toContain(ap.status);
    return join.body;
  }
  async function invite(
    o: ApiRow,
    vendorId: string,
    emp: ApiRow,
    permissions: string[],
  ) {
    return req('POST', `/vendors/${vendorId}/team-invitations`, o.token, {
      name: emp.name,
      phone: emp.phone,
      role: 'staff',
      permissions,
    });
  }
  async function inviteAccept(emp: ApiRow, permissions: string[]) {
    const inv = await invite(owner, vendor.id, emp, permissions);
    expect([200, 201]).toContain(inv.status);
    expect(inv.body.status).toBe('pending');
    const acc = await req(
      'POST',
      `/team-invitations/${inv.body.id}/accept`,
      emp.token,
      {},
    );
    expect([200, 201]).toContain(acc.status);
    const team = await req('GET', `/vendors/${vendor.id}/team`, owner.token);
    const row = asRows(asRows(team.body)).find((m) => m.userId === emp.id);
    expect(row).toBeTruthy();
    return row;
  }
  async function orderWithReceipt() {
    const o = await req('POST', '/orders', customer.token, {
      vendorId: vendor.id,
      items: [{ productId: product.id, quantity: 1 }],
      deliveryType: 'pickup',
      paymentMethod: 'instapay',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(o.status);
    const rc = await req(
      'POST',
      `/orders/${o.body.id}/receipt`,
      customer.token,
      {
        method: 'instapay',
        receiptNumber: `R13-${o.body.id.slice(0, 8)}-${seq++}`,
        amount: 60,
      },
    );
    expect([200, 201]).toContain(rc.status);
    return o.body;
  }

  beforeAll(async () => {
    const r = await req('POST', '/auth/login', undefined, {
      phone: '01000000000',
      password: process.env.OWNER_PASSWORD,
    });
    expect([200, 201]).toContain(r.status);
    admin = r.body.token;
    const catsRes = await req('GET', '/categories', admin);
    for (const c of asRows(catsRes.body)) cats[c.slug] = c.id;
    owner = await freshCustomer('صاحب صيدلية جولة واحد اختبار');
    vendor = await makeVendor(owner, 'صيدلية جولة واحد موظفين');
    const p = await req('POST', `/vendors/${vendor.id}/products`, owner.token, {
      description: 'وصف منتج اختبار',
      nameAr: 'منتج جولة واحد',
      categoryId: cats['pharmacies'],
      price: 60,
      stock: 50,
      kind: 'product',
    });
    expect([200, 201]).toContain(p.status);
    product = p.body;
    otherOwner = await freshCustomer('صاحب نشاط آخر جولة واحد');
    otherVendor = await makeVendor(otherOwner, 'صيدلية أخرى جولة واحد');
    customer = await freshCustomer('زبون جولة واحد موظفين');
    e1 = await freshCustomer('موظف قراءة جولة واحد اختبار');
    e2 = await freshCustomer('موظف محرر جولة واحد اختبار');
    e3 = await freshCustomer('موظف حد أدنى جولة واحد');
    cand = await freshCustomer('مرشح رفض جولة واحد اختبار');
  });

  it('(1) بحث: موبايل 100٪ (وصيغة +20 نفس الرقم) واسم ≥70٪، والاتنين إجباري', async () => {
    const search = (name: string, phone: string, tok = owner.token) =>
      req(
        'GET',
        `/vendors/${vendor.id}/team-invitations/search?name=${encodeURIComponent(name)}&phone=${encodeURIComponent(phone)}`,
        tok,
      );
    // Adv5 P2-8: masked confirmation only, never the full name.
    expect((await search(String(e2.name), e2.phone)).body).toEqual({
      found: true,
      name: 'موظف م…',
    } as ApiRow);
    // صيغة دولية لنفس الرقم = نفس الموبايل 100٪
    expect(
      (await search(String(e2.name), `+20${e2.phone.slice(1)}`)).body.found,
    ).toBe(true);
    expect(
      (await search(String(e2.name), `0020${e2.phone.slice(1)}`)).body.found,
    ).toBe(true);
    // رقم مختلف برقم واحد + اسم مطابق = لا نتيجة
    const wrong = e2.phone.slice(0, -1) + (e2.phone.endsWith('9') ? '8' : '9');
    expect((await search(String(e2.name), wrong)).body).toEqual({
      found: false,
      name: null,
    });
    // اسم قريب ≥70٪ (همزة/حرف ناقص) يظهر، وبعيد لا
    expect(
      (await search('موظف محرر جولة واحد اختبا', e2.phone)).body.found,
    ).toBe(true);
    expect((await search('خالد سمير محمود رضوان', e2.phone)).body.found).toBe(
      false,
    );
    expect((await search('موظف', e2.phone)).body.found).toBe(false);
    // واحد بس من الاتنين = 400
    expect(
      (
        await req(
          'GET',
          `/vendors/${vendor.id}/team-invitations/search?phone=${e2.phone}`,
          owner.token,
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await req(
          'GET',
          `/vendors/${vendor.id}/team-invitations/search?name=${encodeURIComponent(String(e2.name))}`,
          owner.token,
        )
      ).status,
    ).toBe(400);
    // صاحب نشاط آخر ما يبحثش عند نشاطي
    expect(
      (await search(String(e2.name), e2.phone, otherOwner.token)).status,
    ).toBe(403);
    // عميل عادي ما يبحثش
    expect(
      (await search(String(e2.name), e2.phone, customer.token)).status,
    ).toBe(403);
  });

  it('(2) دعوة: أخطاء الإدخال، تكرار معلّقة، رفض ثم إعادة، إلغاء، وقبول الغلط', async () => {
    // اسم بعيد عن المسجل = 404، رقم غير مسجل = 404، دعوة النفس = 400
    expect(
      (
        await req(
          'POST',
          `/vendors/${vendor.id}/team-invitations`,
          owner.token,
          {
            name: 'خالد سمير محمود رضوان',
            phone: cand.phone,
            role: 'staff',
            permissions: [],
          },
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await req(
          'POST',
          `/vendors/${vendor.id}/team-invitations`,
          owner.token,
          {
            name: cand.name,
            phone: '01099998888',
            role: 'staff',
            permissions: [],
          },
        )
      ).status,
    ).toBe(404);
    expect((await invite(owner, vendor.id, owner, asStrings([]))).status).toBe(
      400,
    );
    // صلاحية admin-only في الدعوة = 400
    expect((await invite(owner, vendor.id, cand, ['admin.users'])).status).toBe(
      400,
    );
    // دور غير صالح = 400
    expect(
      (
        await req(
          'POST',
          `/vendors/${vendor.id}/team-invitations`,
          owner.token,
          {
            name: cand.name,
            phone: cand.phone,
            role: 'owner',
            permissions: [],
          },
        )
      ).status,
    ).toBe(400);

    const inv = await invite(owner, vendor.id, cand, ['orders.view']);
    expect([200, 201]).toContain(inv.status);
    // إشعار دعوة وصل المرشح
    expect(await titles(cand.token)).toContain('دعوة للانضمام لفريق نشاط');
    // دعوة معلّقة مكررة = 409
    expect((await invite(owner, vendor.id, cand, ['orders.view'])).status).toBe(
      409,
    );
    // قبول شخص غير المدعو = 403
    expect(
      (
        await req(
          'POST',
          `/team-invitations/${inv.body.id}/accept`,
          customer.token,
          {},
        )
      ).status,
    ).toBe(403);
    // قبل القبول: مفيش عضوية ولا صلاحيات فريق
    const meBefore = await req('GET', '/auth/me', cand.token);
    expect(
      (meBefore.body.teamMemberships ?? []).some(
        (m: ApiRow) => m.vendorId === vendor.id,
      ),
    ).toBe(false);
    // رفض → إشعار للتاجر، والقبول بعد الرفض = 409
    const rej = await req(
      'POST',
      `/team-invitations/${inv.body.id}/reject`,
      cand.token,
      {},
    );
    expect([200, 201]).toContain(rej.status);
    expect(await titles(owner.token)).toContain('رُفضت دعوة انضمام');
    expect(
      (
        await req(
          'POST',
          `/team-invitations/${inv.body.id}/accept`,
          cand.token,
          {},
        )
      ).status,
    ).toBe(409);
    // إعادة دعوة بعد الرفض تنفع، ثم إلغاء التاجر → قبول الملغية 409 وإشعار إلغاء
    const inv2 = await invite(owner, vendor.id, cand, ['orders.view']);
    expect([200, 201]).toContain(inv2.status);
    const cancel = await req(
      'DELETE',
      `/vendors/${vendor.id}/team-invitations/${inv2.body.id}`,
      owner.token,
    );
    expect([200, 201]).toContain(cancel.status);
    expect(await titles(cand.token)).toContain('أُلغيت دعوة انضمام');
    expect(
      (
        await req(
          'POST',
          `/team-invitations/${inv2.body.id}/accept`,
          cand.token,
          {},
        )
      ).status,
    ).toBe(409);
  });

  it('(3) قبول الموظفين التلاتة + عضوية/أسماء + إشعار قبول للتاجر + دعوة عضو نشط 409', async () => {
    rows.e1 = mustRow(await inviteAccept(e1, E1));
    rows.e2 = mustRow(await inviteAccept(e2, E2));
    rows.e3 = mustRow(await inviteAccept(e3, E3));
    const team = await req('GET', `/vendors/${vendor.id}/team`, owner.token);
    const names = asRows(asRows(team.body)).map((m) => m.name);
    expect(names).toEqual(expect.arrayContaining([e1.name, e2.name, e3.name]));
    for (const [emp, perms] of [
      [e1, E1],
      [e2, E2],
      [e3, E3],
    ] as const) {
      const me = await req('GET', '/auth/me', emp.token);
      const mem = mustRow(
        (me.body.teamMemberships ?? []).find(
          (m: ApiRow) => m.vendorId === vendor.id,
        ),
      );
      expect(mem).toBeTruthy();
      expect([...mem.permissions].sort()).toEqual([...perms].sort());
    }
    expect(
      (await titles(owner.token)).filter((t) => t === 'قُبلت دعوة انضمام')
        .length,
    ).toBeGreaterThanOrEqual(3);
    // دعوة عضو نشط أصلًا = 409
    expect((await invite(owner, vendor.id, e1, E1)).status).toBe(409);
    // E-cluster: Team-extra P1-4 — vendor_team.manage alone opens
    // no team list; only the activity owner (or an ACTIVE emergency
    // delegate, redacted) reads it. Plain holders stay 403.
    expect(
      (await req('GET', `/vendors/${vendor.id}/team`, e1.token)).status,
    ).toBe(403);
    expect(
      (await req('GET', `/vendors/${vendor.id}/team`, e2.token)).status,
    ).toBe(403);
    expect(
      (await req('GET', `/vendors/${vendor.id}/team`, owner.token)).status,
    ).toBe(200);
  });

  it('(4) قراءة/تعديل حسب الصلاحية + إشعار طلب جديد للموظف صاحب orders.view والتاجر', async () => {
    order1 = await orderWithReceipt();
    // إشعارات: طلب جديد وصل e1/e2 (orders.view) والتاجر، وما وصلش e3
    expect(await titles(e1.token)).toContain('طلب جديد');
    expect(await titles(e2.token)).toContain('طلب جديد');
    expect(await titles(owner.token)).toContain('طلب جديد');
    expect(await titles(e3.token)).not.toContain('طلب جديد');
    // إيصال جديد: صاحب confirm_payment (e2) والتاجر، لا e1 ولا e3
    expect(await titles(e2.token)).toContain('إيصال دفع جديد لطلب');
    expect(await titles(owner.token)).toContain('إيصال دفع جديد لطلب');
    expect(await titles(e1.token)).not.toContain('إيصال دفع جديد لطلب');
    expect(await titles(e3.token)).not.toContain('إيصال دفع جديد لطلب');

    // قراءة الطلبات: e1/e2 يشوفوا طلب النشاط، e3 لا
    for (const emp of [e1, e2]) {
      const list = await req('GET', '/orders', emp.token);
      expect(asRows(asRows(list.body)).some((o) => o.id === order1.id)).toBe(
        true,
      );
    }
    const list3 = await req('GET', '/orders', e3.token);
    expect(asRows(asRows(list3.body)).some((o) => o.id === order1.id)).toBe(
      false,
    );

    // تعديل: e1 قراءة فقط ما يغيّرش حالة ولا يضيف/يعدّل/يمسح منتج
    expect(
      (
        await req('PATCH', `/orders/${order1.id}/status`, e1.token, {
          status: 'preparing',
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await req('POST', `/vendors/${vendor.id}/products`, e1.token, {
          description: 'وصف',
          nameAr: 'منتج ممنوع',
          categoryId: cats['pharmacies'],
          price: 10,
          stock: 5,
        })
      ).status,
    ).toBe(403);
    expect(
      (await req('PATCH', `/products/${product.id}`, e1.token, { price: 61 }))
        .status,
    ).toBe(403);
    expect(
      (await req('DELETE', `/products/${product.id}`, e1.token)).status,
    ).toBe(403);
    // e3 حد أدنى: لا منتج ولا حالة
    expect(
      (
        await req('POST', `/vendors/${vendor.id}/products`, e3.token, {
          description: 'وصف',
          nameAr: 'منتج ممنوع ٣',
          categoryId: cats['pharmacies'],
          price: 10,
          stock: 5,
        })
      ).status,
    ).toBe(403);
    // e2 محرر: يضيف ويعدّل منتج، لكن بلا products.delete ما يمسحش
    const np = await req('POST', `/vendors/${vendor.id}/products`, e2.token, {
      description: 'وصف منتج موظف',
      nameAr: 'منتج موظف محرر',
      categoryId: cats['pharmacies'],
      price: 25,
      stock: 5,
    });
    expect([200, 201]).toContain(np.status);
    const upd = await req('PATCH', `/products/${np.body.id}`, e2.token, {
      price: 30,
    });
    expect([200, 201]).toContain(upd.status);
    expect(Number(upd.body.price)).toBe(30);
    expect(
      (await req('DELETE', `/products/${np.body.id}`, e2.token)).status,
    ).toBe(403);
    // منتج نشاط آخر: e2 ما يعدّلوش حتى بصلاحية التعديل عند نشاطه
    const op = await req(
      'POST',
      `/vendors/${otherVendor.id}/products`,
      otherOwner.token,
      {
        description: 'وصف',
        nameAr: 'منتج نشاط آخر',
        categoryId: cats['pharmacies'],
        price: 10,
        stock: 5,
      },
    );
    expect([200, 201]).toContain(op.status);
    expect(
      (await req('PATCH', `/products/${op.body.id}`, e2.token, { price: 99 }))
        .status,
    ).toBe(403);
  });

  it('(5) إيصالات بصلاحية صريحة بس: طلب وحجز، تأكيد ورفض، وإشعار مزدوج', async () => {
    // e1 (payments.view بلا confirm) ما يشوفش المعلّق ولا يأكد/يرفض
    const pend1 = await req('GET', '/payments/pending-receipts', e1.token);
    expect(pend1.status).toBe(200);
    expect(
      asRows(asRows(pend1.body)).some((r) => r.orderId === order1.id),
    ).toBe(false);
    expect(
      (await req('POST', `/orders/${order1.id}/confirm-receipt`, e1.token, {}))
        .status,
    ).toBe(403);
    expect(
      (
        await req('POST', `/orders/${order1.id}/reject-receipt`, e1.token, {
          reason: 'x',
        })
      ).status,
    ).toBe(403);
    expect(
      (await req('POST', `/orders/${order1.id}/confirm-receipt`, e3.token, {}))
        .status,
    ).toBe(403);
    // e2 بالصلاحية الصريحة يشوف ويأكد
    const pend2 = await req('GET', '/payments/pending-receipts', e2.token);
    expect(
      asRows(asRows(pend2.body)).some((r) => r.orderId === order1.id),
    ).toBe(true);
    const cf = await req(
      'POST',
      `/orders/${order1.id}/confirm-receipt`,
      e2.token,
      {},
    );
    expect([200, 201]).toContain(cf.status);
    expect(cf.body.status).toBe('confirmed');
    expect(await titles(owner.token)).toContain('تم تأكيد إيصال دفع');
    // e2 يحدّث حالة الطلب بعد التأكيد؛ e1 لا
    expect([200, 201]).toContain(
      (
        await req('PATCH', `/orders/${order1.id}/status`, e2.token, {
          status: 'preparing',
        })
      ).status,
    );
    // رفض إيصال طلب تاني بـe2
    const o2 = await orderWithReceipt();
    expect(
      (
        await req('POST', `/orders/${o2.id}/reject-receipt`, e1.token, {
          reason: 'x',
        })
      ).status,
    ).toBe(403);
    expect([200, 201]).toContain(
      (
        await req('POST', `/orders/${o2.id}/reject-receipt`, e2.token, {
          reason: 'المبلغ مش واصل',
        })
      ).status,
    );
    expect(await titles(owner.token)).toContain('تم رفض إيصال دفع');
    // حجز خدمة + إيصال: e1 لا يؤكد، e2 يؤكد بالصلاحية الصريحة
    // E-cluster: bookings refuse physical products — create a
    // bookable service for this leg (the order product stays).
    const svc = await req(
      'POST',
      `/vendors/${vendor.id}/products`,
      owner.token,
      {
        description: 'خدمة اختبار',
        nameAr: 'خدمة جولة واحد',
        categoryId: cats['pharmacies'],
        price: 60,
        stock: 50,
        kind: 'service',
      },
    );
    expect([200, 201]).toContain(svc.status);
    const bk = await req('POST', '/bookings/service', customer.token, {
      vendorId: vendor.id,
      productId: svc.body.id,
      date: datePlus(20),
      timeSlot: '12:00',
      paymentMethod: 'instapay',
    });
    expect([200, 201]).toContain(bk.status);
    const rc = await req(
      'POST',
      `/bookings/${bk.body.id}/receipt`,
      customer.token,
      {
        method: 'instapay',
        receiptNumber: `R13-BK-${bk.body.id.slice(0, 8)}`,
        amount: Number(bk.body.totalPrice),
      },
    );
    expect([200, 201]).toContain(rc.status);
    expect(await titles(e2.token)).toContain('إيصال دفع جديد لحجز');
    expect(
      (
        await req(
          'POST',
          `/bookings/${bk.body.id}/confirm-receipt`,
          e1.token,
          {},
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await req(
          'POST',
          `/bookings/${bk.body.id}/confirm-receipt`,
          e3.token,
          {},
        )
      ).status,
    ).toBe(403);
    const cfb = await req(
      'POST',
      `/bookings/${bk.body.id}/confirm-receipt`,
      e2.token,
      {},
    );
    expect([200, 201]).toContain(cfb.status);
    expect(cfb.body.status).toBe('confirmed');
    expect(await titles(owner.token)).toContain('تم تأكيد إيصال دفع حجز');
    // قراءة الحجز: e1 (bookings.view) يشوف، e3 لا
    expect((await req('GET', `/bookings/${bk.body.id}`, e1.token)).status).toBe(
      200,
    );
    expect((await req('GET', `/bookings/${bk.body.id}`, e3.token)).status).toBe(
      403,
    );
  });

  it('(6) تقارير كل موظف حسب payments.view ونطاق نشاطه بس', async () => {
    // مدفوعات النشاط: e1/e2 يقرأوا نفس أرقام التاجر، e3 محجوب
    const payOwner = await req(
      'GET',
      `/payments/vendor?vendorId=${vendor.id}`,
      owner.token,
    );
    expect(payOwner.status).toBe(200);
    const sum = (rows: ApiRow[]) =>
      Math.round(rows.reduce((a, p) => a + Number(p.amount), 0) * 100) / 100;
    for (const emp of [e1, e2]) {
      const pay = await req(
        'GET',
        `/payments/vendor?vendorId=${vendor.id}`,
        emp.token,
      );
      expect(pay.status).toBe(200);
      expect(sum(asRows(pay.body))).toBe(sum(asRows(payOwner.body)));
      expect(asRows(pay.body).length).toBe(asRows(payOwner.body).length);
    }
    expect(
      (await req('GET', `/payments/vendor?vendorId=${vendor.id}`, e3.token))
        .status,
    ).toBe(403);
    // نشاط آخر: حتى صاحب payments.view عندي محجوب عنه
    expect(
      (
        await req(
          'GET',
          `/payments/vendor?vendorId=${otherVendor.id}`,
          e1.token,
        )
      ).status,
    ).toBe(403);
    // التقرير المالي: e1 يشوف سطور نشاطه، e3 ما يشوفش سطور النشاط
    const rep1 = await req('GET', '/finance/report', e1.token);
    expect(rep1.status).toBe(200);
    expect(rep1.body.lines.some((l) => l.vendorId === vendor.id)).toBe(true);
    const rep3 = await req('GET', '/finance/report', e3.token);
    expect(rep3.status).toBe(200);
    expect(rep3.body.lines.some((l) => l.vendorId === vendor.id)).toBe(false);
    // اختيار نشاط غير مخوّل في التقرير = 403
    expect(
      (
        await req(
          'GET',
          `/finance/report?personType=vendor&personId=${otherVendor.id}`,
          e1.token,
        )
      ).status,
    ).toBe(403);
    // دفتر الاشتراك/العمولة + تسوية الاستردادات + حساب النشاط
    // تسوية الاستردادات بصلاحية refunds.view صريحة: e2 معاه، e1 لا
    expect(
      (await req('GET', `/refunds/settlement/${vendor.id}`, e2.token)).status,
    ).toBe(200);
    expect(
      (await req('GET', `/refunds/settlement/${vendor.id}`, e1.token)).status,
    ).toBe(403);
    expect(
      (await req('GET', `/refunds/settlement/${vendor.id}`, e3.token)).status,
    ).toBe(403);
    for (const path of [
      `/subscriptions/vendor/${vendor.id}`,
      `/finance/vendor-account?vendorId=${vendor.id}`,
      '/finance/ledger',
    ]) {
      expect({
        path,
        st: (await req('GET', String(path), e1.token)).status,
      }).toEqual({
        path,
        st: 200,
      });
      const st3 = (await req('GET', String(path), e3.token)).status;
      // e3 بلا payments.view: لا أرقام نشاط (403 أو نطاق عميل فارغ في ledger)
      if (path === '/finance/ledger') expect([200, 403]).toContain(st3);
      else expect({ path, st3 }).toEqual({ path, st3: 403 });
    }
    // تصدير CSV (ADM-016): payments.view عرض بس — موظف الفريق
    // e1 لا يصدّر مال النشاط (403)، وصاحب النشاط يصدّر (200)،
    // وe3 بنطاقه الذاتي لا يصدّر سطور النشاط.
    const csv1 = await req('GET', '/finance/export/report.csv', e1.token);
    expect(csv1.status).toBe(403);
    const csvOwner = await req(
      'GET',
      '/finance/export/report.csv',
      owner.token,
    );
    expect(csvOwner.status).toBe(200);
    const csv3 = await req('GET', '/finance/export/report.csv', e3.token);
    expect(csv3.status).toBe(200);
    expect(JSON.stringify(csv3.body)).not.toContain(
      order1.orderNumber ?? 'DN-',
    );
  });

  it('(7) موظف لا يمنح صلاحيات حد مهما كانت صلاحياته (e2 معاه vendor_team.manage)', async () => {
    const attempt = (r: { status: number; body: ApiRow }) => {
      expect(r.status).toBe(403);
      expect(JSON.stringify(r.body)).toContain('صاحب النشاط بس');
    };
    attempt(await invite(e2, vendor.id, cand, ['orders.view']));
    attempt(
      await req('POST', `/vendors/${vendor.id}/team`, e2.token, {
        name: cand.name,
        phone: cand.phone,
        role: 'staff',
        permissions: ['orders.view'],
      }),
    );
    attempt(
      await req(
        'GET',
        `/vendors/${vendor.id}/team-invitations/search?name=${encodeURIComponent(String(cand.name))}&phone=${cand.phone}`,
        e2.token,
      ),
    );
    attempt(
      await req('PATCH', `/vendors/${vendor.id}/team/${rows.e1.id}`, e2.token, {
        permissions: ['orders.view', 'orders.confirm_payment'],
      }),
    );
    // حتى صلاحياته هو ما يعدّلهاش
    attempt(
      await req('PATCH', `/vendors/${vendor.id}/team/${rows.e2.id}`, e2.token, {
        permissions: [...E2, 'products.delete'],
      }),
    );
    attempt(
      await req('PATCH', `/vendors/${vendor.id}/team/${rows.e3.id}`, e2.token, {
        status: 'inactive',
      }),
    );
    attempt(
      await req('DELETE', `/vendors/${vendor.id}/team/${rows.e3.id}`, e2.token),
    );
    // إلغاء دعوة معلّقة دعاها التاجر
    const inv = await invite(owner, vendor.id, cand, ['orders.view']);
    expect([200, 201]).toContain(inv.status);
    attempt(
      await req(
        'DELETE',
        `/vendors/${vendor.id}/team-invitations/${inv.body.id}`,
        e2.token,
      ),
    );
    expect([200, 201]).toContain(
      (
        await req(
          'DELETE',
          `/vendors/${vendor.id}/team-invitations/${inv.body.id}`,
          owner.token,
        )
      ).status,
    );
    // صلاحيات e1 زي ما هي بعد كل المحاولات
    const team = await req('GET', `/vendors/${vendor.id}/team`, owner.token);
    const r1 = mustRow(
      asRows(asRows(team.body)).find((m) => m.userId === e1.id),
    );
    expect([...r1.permissions].sort()).toEqual([...E1].sort());
  });

  it('(8) موظف لا يحذف مديره ولا نشاطه ولا يسرق ملكيته', async () => {
    expect(
      (await req('DELETE', `/admin/users/${owner.id}`, e2.token)).status,
    ).toBe(403);
    expect(
      (await req('DELETE', `/vendors/${vendor.id}`, e2.token)).status,
    ).toBe(403);
    // نقل الملكية عبر تعديل الملف أو الحالة ممنوع/مهمل
    const patch = await req('PATCH', `/vendors/${vendor.id}`, e2.token, {
      ownerId: e2.id,
      nameAr: 'اسم مسروق',
    });
    expect([200, 201, 403]).toContain(patch.status);
    const after = await req('GET', `/vendors/${vendor.id}`, owner.token);
    expect(after.body.ownerId).toBe(owner.id);
    expect(after.body.nameAr).toBe(vendor.nameAr);
    // بيانات دفع المدير: e2 بلا تفويض صريح ما يغيّرهاش
    const pd = await req(
      'PATCH',
      `/vendors/${vendor.id}/payment-details`,
      e2.token,
      {
        paymentDetails: { instapay: 'thief@instapay', instapayName: 'حرامي' },
      },
    );
    expect(pd.status).toBe(403);
    // حساب المدير شغال ولسه صاحب النشاط
    const me = await req('GET', '/auth/me', owner.token);
    expect(me.status).toBe(200);
  });

  it('(9) تعديل دور عضو الفريق: قيمة غلط أو مندوب عند نشاط غير شركة = 400', async () => {
    expect(
      (
        await req(
          'PATCH',
          `/vendors/${vendor.id}/team/${rows.e3.id}`,
          owner.token,
          { role: 'garbage-role' },
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await req(
          'PATCH',
          `/vendors/${vendor.id}/team/${rows.e3.id}`,
          owner.token,
          { role: 'courier' },
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await req(
          'PATCH',
          `/vendors/${vendor.id}/team/${rows.e3.id}`,
          owner.token,
          { role: 'owner' },
        )
      ).status,
    ).toBe(400);
    // دور صالح يتنفذ ويوصل الموظف إشعار تحديث
    const ok = await req(
      'PATCH',
      `/vendors/${vendor.id}/team/${rows.e3.id}`,
      owner.token,
      { role: 'cashier' },
    );
    expect([200, 201]).toContain(ok.status);
    expect(ok.body.role).toBe('cashier');
    expect(await titles(e3.token)).toContain('اتحدّثت صلاحياتك عند النشاط');
  });

  it('(10) منح وسحب صلاحية من التاجر يسري فورًا + إشعار للموظف', async () => {
    // منح e3 orders.view → يشوف طلبات النشاط فورًا
    const grant = await req(
      'PATCH',
      `/vendors/${vendor.id}/team/${rows.e3.id}`,
      owner.token,
      { permissions: ['products.view', 'orders.view'] },
    );
    expect([200, 201]).toContain(grant.status);
    const list = await req('GET', '/orders', e3.token);
    expect(asRows(asRows(list.body)).some((o) => o.id === order1.id)).toBe(
      true,
    );
    // سحبها → يختفي فورًا
    const revoke = await req(
      'PATCH',
      `/vendors/${vendor.id}/team/${rows.e3.id}`,
      owner.token,
      { permissions: E3 },
    );
    expect([200, 201]).toContain(revoke.status);
    const list2 = await req('GET', '/orders', e3.token);
    expect(asRows(asRows(list2.body)).some((o) => o.id === order1.id)).toBe(
      false,
    );
    // أكواد المنصة عند التعديل = 400 والصلاحيات ما تتغيرش؛
    // وrefunds.execute قابلة للمنح لموظف النشاط (2026-12-15) ثم ترجع.
    expect(
      (
        await req(
          'PATCH',
          `/vendors/${vendor.id}/team/${rows.e3.id}`,
          owner.token,
          { permissions: ['products.view', 'admin.config'] },
        )
      ).status,
    ).toBe(400);
    const grantRefund = await req(
      'PATCH',
      `/vendors/${vendor.id}/team/${rows.e3.id}`,
      owner.token,
      { permissions: [...E3, 'refunds.execute'] },
    );
    expect([200, 201]).toContain(grantRefund.status);
    expect(grantRefund.body.permissions).toContain('refunds.execute');
    const restoreE3 = await req(
      'PATCH',
      `/vendors/${vendor.id}/team/${rows.e3.id}`,
      owner.token,
      { permissions: E3 },
    );
    expect([200, 201]).toContain(restoreE3.status);
  });

  it('(11) تعطيل موظف يوقف صلاحياته، وتفعيله يرجّعها', async () => {
    const off = await req(
      'PATCH',
      `/vendors/${vendor.id}/team/${rows.e1.id}`,
      owner.token,
      { status: 'inactive' },
    );
    expect([200, 201]).toContain(off.status);
    const list = await req('GET', '/orders', e1.token);
    expect(asRows(asRows(list.body)).some((o) => o.id === order1.id)).toBe(
      false,
    );
    expect(
      (await req('GET', `/payments/vendor?vendorId=${vendor.id}`, e1.token))
        .status,
    ).toBe(403);
    const me = await req('GET', '/auth/me', e1.token);
    expect(
      (me.body.teamMemberships ?? []).some(
        (m: ApiRow) => m.vendorId === vendor.id,
      ),
    ).toBe(false);
    const on = await req(
      'PATCH',
      `/vendors/${vendor.id}/team/${rows.e1.id}`,
      owner.token,
      { status: 'active' },
    );
    expect([200, 201]).toContain(on.status);
    const list2 = await req('GET', '/orders', e1.token);
    expect(asRows(asRows(list2.body)).some((o) => o.id === order1.id)).toBe(
      true,
    );
  });

  it('(12) إزالة موظف ترجّعه عميل عادي فورًا + إشعار، وإعادة دعوته تنفع', async () => {
    const rm = await req(
      'DELETE',
      `/vendors/${vendor.id}/team/${rows.e3.id}`,
      owner.token,
    );
    expect([200, 201]).toContain(rm.status);
    expect(await titles(e3.token)).toContain('تمت إزالتك من فريق نشاط');
    const me = await req('GET', '/auth/me', e3.token);
    expect(me.status).toBe(200);
    expect(
      (me.body.teamMemberships ?? []).some(
        (m: ApiRow) => m.vendorId === vendor.id,
      ),
    ).toBe(false);
    // صلاحيات الفريق راحت: لا منتج ولا طلبات نشاط ولا تقارير
    expect(
      (
        await req('POST', `/vendors/${vendor.id}/products`, e3.token, {
          description: 'وصف',
          nameAr: 'منتج بعد الإزالة',
          categoryId: cats['pharmacies'],
          price: 10,
          stock: 5,
        })
      ).status,
    ).toBe(403);
    expect(
      (await req('GET', `/payments/vendor?vendorId=${vendor.id}`, e3.token))
        .status,
    ).toBe(403);
    // لكنه عميل شغال: يسجّل دخول ويطلب لنفسه
    const login = await req('POST', '/auth/login', undefined, {
      phone: e3.phone,
      password: 'TestPass2026!',
    });
    expect([200, 201]).toContain(login.status);
    const own = await req('POST', '/orders', e3.token, {
      vendorId: vendor.id,
      items: [{ productId: product.id, quantity: 1 }],
      deliveryType: 'pickup',
      paymentMethod: 'instapay',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(own.status);
    // إعادة دعوة وقبول بعد الإزالة
    rows.e3 = mustRow(await inviteAccept(e3, E3));
    const me2 = await req('GET', '/auth/me', e3.token);
    expect(
      (me2.body.teamMemberships ?? []).some(
        (m: ApiRow) => m.vendorId === vendor.id,
      ),
    ).toBe(true);
    // إزالة أخيرة نظيفة
    expect([200, 201]).toContain(
      (
        await req(
          'DELETE',
          `/vendors/${vendor.id}/team/${rows.e3.id}`,
          owner.token,
        )
      ).status,
    );
  });
});
