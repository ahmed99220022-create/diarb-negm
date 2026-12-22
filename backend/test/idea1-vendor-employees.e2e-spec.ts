// فكرة 1 (أحمد 2026-12-10) — موظفين التاجر، e2e HTTP على $API_BASE
// بقاعدة مزروعة طازجة:
//  1. بحث إضافة الموظف: الموبايل 100٪ والاسم ≥70٪ تشابه (حدود صريحة).
//  2. دعوة/قبول، وعضوية الموظف في /auth/me (مدخل لوحة النشاط)،
//     وأسماء الموظفين في قائمة الفريق (مش UUID).
//  3. حجوزات بصلاحية bookings.view وتنفيذها في الـ API.
//  4. تأكيد/رفض الإيصال بصلاحية صريحة بس (orders/bookings
//     .confirm_payment) — من غيرها 403، وبيها يتنفذ مع إشعار مزدوج
//     موظف+تاجر. admin-only مرفوضة عند الكتابة.
//  5. إشعارات شغل مزدوجة: طلب/إيصال جديد يوصل الموظف صاحب الصلاحية
//     والتاجر معًا.
import { lettersOnlyName } from './letters-name';
interface ApiBody {
  code: unknown;
  found: boolean;
  id: string;
  items: ApiBody;
  name: string;
  permissions: string;
  status: string;
  teamMemberships: ApiBodyTeamMemberships;
  token: string;
  totalPrice: unknown;
  [key: string]: unknown;
}
interface VendorOwner {
  id: string;
  name: string;
  phone: string;
  token: string;
}
interface ApiBodyItem {
  id: string;
  name: unknown;
  orderId: string;
  slug: string;
  titleAr: string;
  userId: unknown;
}
type ApiBodyTeamMemberships = ApiBodyTeamMembershipsItem[];
interface ApiBodyTeamMembershipsItem {
  permissions: string;
  vendorId: string;
  vendorName: unknown;
}
function asArray(value: ApiBody): ApiBodyItem[];
function asArray<Item>(value: Item[]): Item[];
function asArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('expected an array response');
  return value as unknown[];
}

const BASE = process.env.API_BASE || 'http://localhost:3000';
jest.setTimeout(90000);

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
  return { status: res.status, body: body };
}
let seq = 0;
const freshPhone = () => `015${String(Date.now()).slice(-7)}${seq++ % 10}`;
async function ownerToken() {
  const r = await req('POST', '/auth/login', undefined, {
    phone: '01000000000',
    password: process.env.OWNER_PASSWORD,
  });
  expect([200, 201]).toContain(r.status);
  return r.body.token;
}
async function freshCustomer(name: string) {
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
async function bell(token: string) {
  const r = await req('GET', '/notifications?limit=100', token);
  expect(r.status).toBe(200);
  return asArray(Array.isArray(r.body) ? r.body : (r.body.items ?? []));
}
const datePlus = (days: number) =>
  new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);

describe('idea1 vendor employees (Ahmed 2026-12-10)', () => {
  let admin = '';
  const cats: Record<string, string> = {};
  let vendorOwner!: VendorOwner;
  let vendor!: ApiBody;
  let product!: ApiBody;
  let eduOwner!: VendorOwner;
  let eduVendor!: ApiBody;
  let eduProduct!: ApiBody;
  let customer!: VendorOwner;
  let empA!: VendorOwner; // view only (orders/bookings/payments) — no receipt decision
  let empB!: VendorOwner; // + explicit receipt permission
  let empC!: VendorOwner; // orders.view only
  let empBRowId = '';

  async function makeVendor(
    owner: VendorOwner,
    slug: string,
    name: string,
    kind: 'product' | 'service' = 'product',
  ) {
    const join = await req('POST', '/vendors', owner.token, {
      nameAr: name,
      categoryId: cats[slug],
      phone: owner.phone,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
      paymentDetails: {
        wallets: { vodafone: '01044444444' },
        walletNames: { vodafone: name },
        instapay: 'idea1@instapay',
        instapayName: name,
      },
    });
    expect([200, 201]).toContain(join.status);
    const ap = await req('POST', `/vendors/${join.body.id}/approve`, admin, {
      categoryId: cats[slug],
      revenueModel: 'subscription',
      amountMonthly: 0,
      commissionPercent: 0,
    });
    expect([200, 201]).toContain(ap.status);
    const p = await req(
      'POST',
      `/vendors/${join.body.id}/products`,
      owner.token,
      {
        description: 'وصف منتج اختبار',
        nameAr: `منتج ${name}`,
        categoryId: cats[slug],
        price: 60,
        stock: 50,
        // E-cluster: service bookings refuse physical products
        // («الحجز للخدمات القابلة للحجز بس») — the education
        // fixture is booked, so it must be a service.
        kind,
      },
    );
    expect([200, 201]).toContain(p.status);
    return { vendor: join.body, product: p.body };
  }
  async function inviteAndAccept(
    owner: VendorOwner,
    vendorId: string,
    emp: VendorOwner,
    permissions: string[],
  ) {
    const inv = await req(
      'POST',
      `/vendors/${vendorId}/team-invitations`,
      owner.token,
      {
        name: emp.name,
        phone: emp.phone,
        role: 'staff',
        permissions,
      },
    );
    expect([200, 201]).toContain(inv.status);
    expect(inv.body.status).toBe('pending');
    const acc = await req(
      'POST',
      `/team-invitations/${inv.body.id}/accept`,
      emp.token,
      {},
    );
    expect([200, 201]).toContain(acc.status);
    const team = await req('GET', `/vendors/${vendorId}/team`, owner.token);
    const row = asArray(team.body).find((m) => m.userId === emp.id)!;
    expect(row).toBeTruthy();
    return row;
  }
  async function orderWithReceipt() {
    const o = await req('POST', '/orders', customer.token, {
      vendorId: vendor.id,
      items: [{ productId: product.id, quantity: 1 }],
      deliveryType: 'delivery',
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
        receiptNumber: `I1-${o.body.id.slice(0, 8)}-${seq++}`,
        amount: 60,
      },
    );
    expect([200, 201]).toContain(rc.status);
    return o.body;
  }

  beforeAll(async () => {
    admin = await ownerToken();
    const catsRes = await req('GET', '/categories', admin);
    for (const c of asArray(catsRes.body)) cats[c.slug] = c.id;
    expect(cats['pharmacies']).toBeTruthy();
    expect(cats['education']).toBeTruthy();
    vendorOwner = await freshCustomer('صاحب نشاط فكرة واحد اختبار');
    ({ vendor, product } = await makeVendor(
      vendorOwner,
      'pharmacies',
      'صيدلية موظفين فكرة واحد',
    ));
    eduOwner = await freshCustomer('صاحب مركز فكرة واحد اختبار');
    ({ vendor: eduVendor, product: eduProduct } = await makeVendor(
      eduOwner,
      'education',
      'مركز موظفين فكرة واحد',
      'service',
    ));
    customer = await freshCustomer('زبون اختبار فكرة واحد توصيل');
    empA = await freshCustomer('موظف عرض فكرة واحد اختبار');
    empB = await freshCustomer('موظف إيصالات فكرة واحد اختبار');
    empC = await freshCustomer('موظف طلبات فكرة واحد اختبار');
  });

  it('(1) حدود البحث: موبايل 100٪ واسم ≥70٪', async () => {
    const search = (name: string, phone: string) =>
      req(
        'GET',
        `/vendors/${vendor.id}/team-invitations/search?name=${encodeURIComponent(name)}&phone=${encodeURIComponent(phone)}`,
        vendorOwner.token,
      );
    // رقم غلط + اسم مطابق تمامًا = لا نتيجة
    expect((await search(empB.name, '01099999999')).body).toEqual({
      found: false,
      name: null,
    });
    // رقم صح + اسم تحت 70٪ = لا نتيجة
    expect((await search('موظف إيصالات', empB.phone)).body.found).toBe(false);
    expect((await search('خالد سمير محمود رضوان', empB.phone)).body.found).toBe(
      false,
    );
    // رقم صح + اسم ≥70٪ مش بالظبط (همزة/حرف ناقص) = يظهر
    // بالاسم مقنّعًا (Adv5 P2-8: الاسم الأول + أول حرف من التاني،
    // أبدًا الاسم المسجّل كاملًا — البحث مش أوراكل هوية)
    const near = await search('موظف ايصالات فكرة واحد اختبار', empB.phone);
    expect(near.body).toEqual({ found: true, name: 'موظف إ…' });
    expect(
      (await search('موظف إيصالات فكرة واحد اختبا', empB.phone)).body.found,
    ).toBe(true);
    // اسم ناقص أو رقم ناقص = خطأ
    const onlyPhone = await req(
      'GET',
      `/vendors/${vendor.id}/team-invitations/search?phone=${empB.phone}`,
      vendorOwner.token,
    );
    expect(onlyPhone.status).toBe(400);
    const onlyName = await req(
      'GET',
      `/vendors/${vendor.id}/team-invitations/search?name=${encodeURIComponent(empB.name)}`,
      vendorOwner.token,
    );
    expect(onlyName.status).toBe(400);
  });

  it('(2) دعوة/قبول + عضوية في /auth/me + أسماء في قائمة الفريق', async () => {
    await inviteAndAccept(vendorOwner, vendor.id, empA, [
      'orders.view',
      'bookings.view',
      'payments.view',
    ]);
    const rowB = await inviteAndAccept(vendorOwner, vendor.id, empB, [
      'orders.view',
      'bookings.view',
      'payments.view',
      'orders.confirm_payment',
      'bookings.confirm_payment',
    ]);
    empBRowId = rowB.id;
    await inviteAndAccept(vendorOwner, vendor.id, empC, ['orders.view']);
    // أسماء مش UUID
    const team = await req(
      'GET',
      `/vendors/${vendor.id}/team`,
      vendorOwner.token,
    );
    const names = asArray(team.body).map((m) => m.name);
    expect(names).toContain(empA.name);
    expect(names).toContain(empB.name);
    // مدخل الموظف: /auth/me شايل عضويته وصلاحياته
    const me = await req('GET', '/auth/me', empB.token);
    expect(me.status).toBe(200);
    const mem = (me.body.teamMemberships ?? []).find(
      (m) => m.vendorId === vendor.id,
    )!;
    expect(mem).toBeTruthy();
    expect(mem.permissions).toContain('orders.confirm_payment');
    expect(mem.vendorName).toBeTruthy();
    // أكواد المنصة مرفوضة عند كتابة صلاحيات الفريق (admin.* محجوبة)
    const bad = await req(
      'PATCH',
      `/vendors/${vendor.id}/team/${empBRowId}`,
      vendorOwner.token,
      { permissions: ['orders.view', 'admin.config'] },
    );
    expect(bad.status).toBe(400);
    // refunds.execute بقت قابلة للمنح لموظف النشاط (أحمد 2026-12-15:
    // التاجر يدي أي صلاحية لموظفيه، مقيدة بنشاطه) — المنح ينجح،
    // وبعدين نرجّع صلاحياته الأصلية عشان باقي الاختبارات تعتمد عليها.
    const origB = [
      'orders.view',
      'bookings.view',
      'payments.view',
      'orders.confirm_payment',
      'bookings.confirm_payment',
    ];
    const grantRefund = await req(
      'PATCH',
      `/vendors/${vendor.id}/team/${empBRowId}`,
      vendorOwner.token,
      { permissions: [...origB, 'refunds.execute'] },
    );
    expect([200, 201]).toContain(grantRefund.status);
    expect(grantRefund.body.permissions).toContain('refunds.execute');
    const restoreB = await req(
      'PATCH',
      `/vendors/${vendor.id}/team/${empBRowId}`,
      vendorOwner.token,
      { permissions: origB },
    );
    expect([200, 201]).toContain(restoreB.status);
  });

  it('(3) إيصال طلب: بلا صلاحية صريحة 403، وبيها تأكيد + إشعار مزدوج', async () => {
    const o = await orderWithReceipt();
    // إشعار شغل مزدوج عند وصول الإيصال: الموظف صاحب الصلاحية + التاجر
    const bellB0 = await bell(empB.token);
    expect(
      asArray(bellB0).some((n) => n.titleAr === 'إيصال دفع جديد لطلب'),
    ).toBe(true);
    const bellOwner0 = await bell(vendorOwner.token);
    expect(
      asArray(bellOwner0).some((n) => n.titleAr === 'إيصال دفع جديد لطلب'),
    ).toBe(true);
    // A بلا صلاحية إيصالات: لا يشوف المعلّق ولا يأكّد
    const pendA = await req('GET', '/payments/pending-receipts', empA.token);
    expect(pendA.status).toBe(200);
    expect(asArray(pendA.body).some((r) => r.orderId === o.id)).toBe(false);
    const cfA = await req(
      'POST',
      `/orders/${o.id}/confirm-receipt`,
      empA.token,
      {},
    );
    expect(cfA.status).toBe(403);
    // B بالصلاحية الصريحة: يشوف المعلّق ويأكّد
    const pendB = await req('GET', '/payments/pending-receipts', empB.token);
    expect(asArray(pendB.body).some((r) => r.orderId === o.id)).toBe(true);
    const cfB = await req(
      'POST',
      `/orders/${o.id}/confirm-receipt`,
      empB.token,
      {},
    );
    expect([200, 201]).toContain(cfB.status);
    expect(cfB.body.status).toBe('confirmed');
    // R4-D401: لا نسخة مرآة للموظف الفاعل؛ صاحب النشاط يأخذ نسخته
    expect(
      asArray(await bell(empB.token)).some(
        (n) => n.titleAr === 'تم تأكيد إيصال دفع',
      ),
    ).toBe(false);
    expect(
      asArray(await bell(vendorOwner.token)).some(
        (n) => n.titleAr === 'تم تأكيد إيصال دفع',
      ),
    ).toBe(true);
  });

  it('(4) رفض إيصال بالصلاحية الصريحة + إشعار مزدوج، ومن غيرها 403', async () => {
    const o = await orderWithReceipt();
    const rjA = await req(
      'POST',
      `/orders/${o.id}/reject-receipt`,
      empA.token,
      { reason: 'رقم غلط' },
    );
    expect(rjA.status).toBe(403);
    const rjB = await req(
      'POST',
      `/orders/${o.id}/reject-receipt`,
      empB.token,
      { reason: 'المبلغ مش واصل' },
    );
    expect([200, 201]).toContain(rjB.status);
    expect(
      asArray(await bell(empB.token)).some(
        (n) => n.titleAr === 'تم رفض إيصال دفع',
      ),
    ).toBe(false); // R4-D402
    expect(
      asArray(await bell(vendorOwner.token)).some(
        (n) => n.titleAr === 'تم رفض إيصال دفع',
      ),
    ).toBe(true);
  });

  it('(5) حجوزات بصلاحية: عرض وتنفيذ، وبلا صلاحية محجوب', async () => {
    // موظفا المركز التعليمي: B بالحجوزات+الإيصالات، C بلا حجوزات
    await inviteAndAccept(eduOwner, eduVendor.id, empB, [
      'bookings.view',
      'bookings.confirm_payment',
      'bookings.cancel',
      'bookings.reschedule',
    ]);
    await inviteAndAccept(eduOwner, eduVendor.id, empC, ['orders.view']);
    const bk = await req('POST', '/bookings/service', customer.token, {
      vendorId: eduVendor.id,
      productId: eduProduct.id,
      date: datePlus(30),
      timeSlot: '15:00',
      paymentMethod: 'instapay',
    });
    expect([200, 201]).toContain(bk.status);
    // B يشوف الحجز، C لا
    const oneB = await req('GET', `/bookings/${bk.body.id}`, empB.token);
    expect(oneB.status).toBe(200);
    const oneC = await req('GET', `/bookings/${bk.body.id}`, empC.token);
    expect(oneC.status).toBe(403);
    const listC = await req('GET', '/bookings', empC.token);
    expect(asArray(listC.body).some((b) => b.id === bk.body.id)).toBe(false);
    // إيصال الحجز: C يرفض تأكيده 403، B يؤكد بالصلاحية الصريحة
    const rc = await req(
      'POST',
      `/bookings/${bk.body.id}/receipt`,
      customer.token,
      {
        method: 'instapay',
        receiptNumber: `I1-BK-${bk.body.id.slice(0, 8)}`,
        amount: Number(bk.body.totalPrice),
      },
    );
    expect([200, 201]).toContain(rc.status);
    const cfC = await req(
      'POST',
      `/bookings/${bk.body.id}/confirm-receipt`,
      empC.token,
      {},
    );
    expect(cfC.status).toBe(403);
    const cfB = await req(
      'POST',
      `/bookings/${bk.body.id}/confirm-receipt`,
      empB.token,
      {},
    );
    expect([200, 201]).toContain(cfB.status);
    expect(cfB.body.status).toBe('confirmed');
    expect(
      asArray(await bell(empB.token)).some(
        (n) => n.titleAr === 'تم تأكيد إيصال دفع حجز',
      ),
    ).toBe(false); // R4-D401/D405
    expect(
      asArray(await bell(eduOwner.token)).some(
        (n) => n.titleAr === 'تم تأكيد إيصال دفع حجز',
      ),
    ).toBe(true);
  });

  it('(6) منتجات/حالة طلب/مدفوعات حسب الصلاحية الصريحة', async () => {
    // B بلا products.create ولا orders.update_status
    const p0 = await req('POST', `/vendors/${vendor.id}/products`, empB.token, {
      description: 'وصف منتج اختبار',
      nameAr: 'منتج موظف ممنوع',
      categoryId: cats['pharmacies'],
      price: 10,
      stock: 5,
    });
    expect(p0.status).toBe(403);
    const o = await orderWithReceipt();
    const cf = await req(
      'POST',
      `/orders/${o.id}/confirm-receipt`,
      empB.token,
      {},
    );
    expect([200, 201]).toContain(cf.status);
    const st0 = await req('PATCH', `/orders/${o.id}/status`, empB.token, {
      status: 'preparing',
    });
    expect(st0.status).toBe(403);
    // مدفوعات النشاط: A بصلاحية payments.view يقرأ، C لا
    const payA = await req(
      'GET',
      `/payments/vendor?vendorId=${vendor.id}`,
      empA.token,
    );
    expect(payA.status).toBe(200);
    const payC = await req(
      'GET',
      `/payments/vendor?vendorId=${vendor.id}`,
      empC.token,
    );
    expect(payC.status).toBe(403);
    // التاجر يمنح B منتجات + تحديث حالة → يتنفذوا
    const grant = await req(
      'PATCH',
      `/vendors/${vendor.id}/team/${empBRowId}`,
      vendorOwner.token,
      {
        permissions: [
          'orders.view',
          'bookings.view',
          'payments.view',
          'orders.confirm_payment',
          'bookings.confirm_payment',
          'orders.update_status',
          'products.create',
          'products.update',
          'products.delete',
        ],
      },
    );
    expect([200, 201]).toContain(grant.status);
    const p1 = await req('POST', `/vendors/${vendor.id}/products`, empB.token, {
      description: 'وصف منتج اختبار',
      nameAr: 'منتج موظف مسموح',
      categoryId: cats['pharmacies'],
      price: 10,
      stock: 5,
    });
    expect([200, 201]).toContain(p1.status);
    const st1 = await req('PATCH', `/orders/${o.id}/status`, empB.token, {
      status: 'preparing',
    });
    expect([200, 201]).toContain(st1.status);
  });
});
