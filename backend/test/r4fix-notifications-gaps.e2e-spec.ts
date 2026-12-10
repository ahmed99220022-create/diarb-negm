// R4-D411..D419 (جولة 4 — بقية فجوات G1..G9): حالات طلب صامتة،
// موظف صاحب صلاحية، شركة مندوب، إعادة تفعيل، رفض/فك إيقاف مندوب،
// اعتماد مدفوع واحد، markBookingPaid ووحدات بلا مرآة، إزالة عضو،
// payments.view وتصعيد عمولة. دلتا معرّفات بالضبط لكل مراقب.
// HTTP حقيقي على $API_BASE بقاعدة مزروعة طازجة (نفس نمط r4fix).
const BASE = process.env.API_BASE || 'http://localhost:3000';
jest.setTimeout(180000);

async function req(method: string, path: string, token?: string, payload?: unknown) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body: body as any };
}
let seq = 0;
const freshPhone = () => `015${String(Date.now()).slice(-7)}${seq++ % 10}`;
async function ownerToken() {
  const r = await req('POST', '/auth/login', undefined, { phone: '01000000000', password: process.env.OWNER_PASSWORD });
  expect([200, 201]).toContain(r.status);
  return r.body.token as string;
}
async function freshCustomer(name: string) {
  const phone = freshPhone();
  const r = await req('POST', '/auth/register', undefined, { phone, password: 'TestPass2026!', fullName: name });
  expect(r.status).toBe(201);
  const v = await req('POST', '/auth/verify-phone', undefined, { phone, code: r.body.code });
  expect([200, 201]).toContain(v.status);
  return { id: r.body.id as string, phone, token: v.body.token as string, name };
}
async function bell(token: string) {
  const r = await req('GET', '/notifications?limit=100', token);
  expect(r.status).toBe(200);
  return (Array.isArray(r.body) ? r.body : (r.body.items ?? [])) as any[];
}
async function snap(people: Record<string, any>) {
  const out: Record<string, Set<string>> = {};
  for (const [k, p] of Object.entries(people)) out[k] = new Set((await bell(p.token)).map((n) => n.id));
  return out;
}
async function delta(people: Record<string, any>, before: Record<string, Set<string>>) {
  const counts: Record<string, number> = {};
  const titles: Record<string, string[]> = {};
  for (const [k, p] of Object.entries(people)) {
    const fresh = (await bell(p.token)).filter((n) => !before[k].has(n.id));
    counts[k] = fresh.length;
    titles[k] = fresh.map((n) => n.titleAr);
  }
  return { counts, titles };
}
const datePlus = (days: number) => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);

describe('r4fix notifications gaps D411-D419', () => {
  let admin = '';
  let cats: Record<string, string> = {};
  let vendorOwner: any; let vendor: any; let product: any;
  let eduOwner: any; let eduVendor: any; let eduProduct: any;
  let companyOwner: any; let companyVendor: any;
  let customer: any; let full: any; let statusEmp: any; let delEmp: any;
  let payEmp: any; let refundEmp: any; let bookPayEmp: any; let reviewEmp: any;
  let courierUser: any; let courierId = '';

  async function makeVendor(owner: any, slug: string, name: string, withProduct = true) {
    const join = await req('POST', '/vendors', owner.token, {
      nameAr: name, categoryId: cats[slug], phone: owner.phone,
      city: 'ديرب نجم', area: 'وسط البلد', lat: 30.751545, lng: 31.457491,
      paymentDetails: {
        wallets: { vodafone: '01044444444' }, walletNames: { vodafone: name },
        instapay: 'r4gaps@instapay', instapayName: name,
      },
    });
    expect([200, 201]).toContain(join.status);
    const ap = await req('POST', `/vendors/${join.body.id}/approve`, admin, {
      categoryId: cats[slug], revenueModel: 'subscription', amountMonthly: 0, commissionPercent: 0,
    });
    expect([200, 201]).toContain(ap.status);
    let prod: any = null;
    if (withProduct) {
      const p = await req('POST', `/vendors/${join.body.id}/products`, owner.token, {
        description: 'وصف منتج اختبار فجوات', nameAr: `منتج ${name}`,
        categoryId: cats[slug], price: 60, stock: 50, kind: 'product',
      });
      expect([200, 201]).toContain(p.status);
      prod = p.body;
    }
    return { vendor: join.body, product: prod };
  }
  async function inviteAndAccept(owner: any, vendorId: string, emp: any, permissions: string[]) {
    const inv = await req('POST', `/vendors/${vendorId}/team-invitations`, owner.token, {
      name: emp.name, phone: emp.phone, role: 'staff', permissions,
    });
    expect([200, 201]).toContain(inv.status);
    const acc = await req('POST', `/team-invitations/${inv.body.id}/accept`, emp.token, {});
    expect([200, 201]).toContain(acc.status);
    return inv.body;
  }
  async function codOrder() {
    const o = await req('POST', '/orders', customer.token, {
      vendorId: vendor.id, items: [{ productId: product.id, quantity: 1 }],
      deliveryType: 'delivery', paymentMethod: 'cash_on_delivery', place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(o.status);
    return o.body;
  }

  beforeAll(async () => {
    admin = await ownerToken();
    const catsRes = await req('GET', '/categories', admin);
    for (const c of catsRes.body as any[]) cats[c.slug] = c.id;
    vendorOwner = await freshCustomer('صاحب نشاط فجوات إشعارات اختبار');
    ({ vendor, product } = await makeVendor(vendorOwner, 'pharmacies', 'صيدلية فجوات إشعارات'));
    eduOwner = await freshCustomer('صاحب مركز فجوات إشعارات اختبار');
    ({ vendor: eduVendor, product: eduProduct } = await makeVendor(eduOwner, 'education', 'مركز فجوات إشعارات'));
    companyOwner = await freshCustomer('صاحب شركة فجوات إشعارات اختبار');
    ({ vendor: companyVendor } = await makeVendor(companyOwner, 'transport', 'شركة فجوات إشعارات', false));
    customer = await freshCustomer('زبون فجوات إشعارات اختبار توصيل');
    full = await freshCustomer('موظف شامل فجوات إشعارات اختبار');
    statusEmp = await freshCustomer('موظف حالة فجوات إشعارات اختبار');
    delEmp = await freshCustomer('موظف توصيل فجوات إشعارات اختبار');
    payEmp = await freshCustomer('موظف مالي فجوات إشعارات اختبار');
    refundEmp = await freshCustomer('موظف استرداد فجوات إشعارات اختبار');
    bookPayEmp = await freshCustomer('موظف دفع حجوزات فجوات اختبار');
    reviewEmp = await freshCustomer('موظف تقييمات فجوات إشعارات اختبار');
    await inviteAndAccept(vendorOwner, vendor.id, full, ['orders.view', 'orders.update_status']);
    await inviteAndAccept(vendorOwner, vendor.id, statusEmp, ['orders.view', 'orders.update_status']);
    await inviteAndAccept(vendorOwner, vendor.id, delEmp, ['deliveries.view']);
    await inviteAndAccept(vendorOwner, vendor.id, payEmp, ['payments.view']);
    await inviteAndAccept(vendorOwner, vendor.id, refundEmp, ['refunds.view']);
    await inviteAndAccept(vendorOwner, vendor.id, reviewEmp, ['vendors.view']);
    await inviteAndAccept(eduOwner, eduVendor.id, bookPayEmp, ['bookings.confirm_payment']);
    courierUser = await freshCustomer('مندوب شركة فجوات إشعارات اختبار');
    const inv = await req('POST', `/vendors/${companyVendor.id}/delivery-company/couriers`, companyOwner.token, {
      name: courierUser.name, phone: courierUser.phone, permissions: ['orders.view'],
    });
    expect([200, 201]).toContain(inv.status);
    const acc = await req('POST', `/team-invitations/${inv.body.id}/accept`, courierUser.token, {});
    expect([200, 201]).toContain(acc.status);
    courierId = acc.body.courier.id;
    const ap = await req('PATCH', `/couriers/${courierId}/approve`, admin, {});
    expect([200, 201]).toContain(ap.status);
    const prof = await req('PATCH', '/couriers/me', courierUser.token, {
      vehicleType: 'motorcycle', coverageAreas: ['ديرب نجم'], gpsAcknowledged: true,
    });
    expect([200, 201]).toContain(prof.status);
    const av = await req('PATCH', '/couriers/me/availability', courierUser.token, { availability: 'available' });
    expect([200, 201]).toContain(av.status);
  });

  it('D416: اعتماد اشتراك مدفوع = إشعار واحد، وعمولة فقط = إشعار واحد بلا دفع', async () => {
    const paidOwner = await freshCustomer('صاحب اعتماد مدفوع فجوات اختبار');
    const join = await req('POST', '/vendors', paidOwner.token, {
      nameAr: 'نشاط اعتماد مدفوع فجوات', categoryId: cats['pharmacies'], phone: paidOwner.phone,
      city: 'ديرب نجم', area: 'وسط البلد', lat: 30.751545, lng: 31.457491,
    });
    expect([200, 201]).toContain(join.status);
    let people = { owner: paidOwner };
    let before = await snap(people);
    const ap = await req('POST', `/vendors/${join.body.id}/approve`, admin, {
      categoryId: cats['pharmacies'], revenueModel: 'subscription',
      amountMonthly: 100, commissionPercent: 5,
    });
    expect([200, 201]).toContain(ap.status);
    let d = await delta(people, before);
    expect(d.counts).toEqual({ owner: 1 });
    expect(d.titles.owner[0]).toContain('وافق على الشروط وادفع اشتراكك الأول');

    const commOwner = await freshCustomer('صاحب اعتماد عمولة فجوات اختبار');
    const join2 = await req('POST', '/vendors', commOwner.token, {
      nameAr: 'نشاط اعتماد عمولة فجوات', categoryId: cats['pharmacies'], phone: commOwner.phone,
      city: 'ديرب نجم', area: 'وسط البلد', lat: 30.751545, lng: 31.457491,
    });
    expect([200, 201]).toContain(join2.status);
    people = { owner: commOwner };
    before = await snap(people);
    const ap2 = await req('POST', `/vendors/${join2.body.id}/approve`, admin, {
      categoryId: cats['pharmacies'], revenueModel: 'commission',
      amountMonthly: 0, commissionPercent: 5,
    });
    expect([200, 201]).toContain(ap2.status);
    d = await delta(people, before);
    expect(d.counts).toEqual({ owner: 1 });
    expect(d.titles.owner[0]).toContain('راجع الشروط واضغط موافق');
  });

  it('D411/D412: تأكيد وتجهيز وwith_courier وon_way وnew بموظف — عميل+صاحب+شامل، صفر للفاعل', async () => {
    const o = await codOrder();
    const people = { owner: vendorOwner, full, statusEmp, delEmp, customer };
    let before = await snap(people);
    let st = await req('PATCH', `/orders/${o.id}/status`, statusEmp.token,
      { status: 'confirmed', prepMinutes: 0 });
    expect(st.status).toBe(200);
    let d = await delta(people, before);
    // delEmp: مهمة التوصيل الجديدة؛ الباقي تأكيد الطلب.
    expect(d.counts).toEqual({ owner: 1, full: 1, statusEmp: 0, delEmp: 1, customer: 1 });

    for (const status of ['preparing', 'with_courier', 'on_way', 'new']) {
      before = await snap(people);
      st = await req('PATCH', `/orders/${o.id}/status`, statusEmp.token,
        { status, prepMinutes: 0 });
      expect(st.status).toBe(200);
      d = await delta(people, before);
      expect(d.counts).toEqual({ owner: 1, full: 1, statusEmp: 0, delEmp: 0, customer: 1 });
    }
  });

  it('D412/D413: رفض مندوب شركة ثم قبول وخطوات وتسليم — الشركة وفريق التوصيل', async () => {
    const o = await codOrder();
    const conf = await req('PATCH', `/orders/${o.id}/status`, vendorOwner.token,
      { status: 'confirmed', prepMinutes: 0 });
    expect([200, 201]).toContain(conf.status);
    const pool = await req('GET', '/deliveries/pool', admin);
    const task = (pool.body as any[]).find((t) => t.orderId === o.id);
    expect(task).toBeTruthy();
    const asg = await req('POST', `/deliveries/${task.id}/assign`, vendorOwner.token, { courierId });
    expect([200, 201]).toContain(asg.status);

    const people = { courier: courierUser, company: companyOwner, owner: vendorOwner, delEmp, customer };
    let before = await snap(people);
    const rj = await req('POST', `/deliveries/${task.id}/reject`, courierUser.token, {});
    expect([200, 201]).toContain(rj.status);
    let d = await delta(people, before);
    expect(d.counts.company).toBe(1);
    expect(d.counts.delEmp).toBe(1);
    expect(d.counts.courier).toBe(0);

    // إعادة إسناد وقبول ثم picked_up/on_way
    const asg2 = await req('POST', `/deliveries/${task.id}/assign`, vendorOwner.token, { courierId });
    expect([200, 201]).toContain(asg2.status);
    const acc = await req('POST', `/deliveries/${task.id}/accept`, courierUser.token, {});
    expect([200, 201]).toContain(acc.status);
    for (const status of ['picked_up', 'on_way']) {
      before = await snap(people);
      const st = await req('PATCH', `/deliveries/${task.id}/status`, courierUser.token, { status });
      expect([200, 201]).toContain(st.status);
      d = await delta(people, before);
      expect(d.counts.company).toBe(1);
      expect(d.counts.delEmp).toBe(1);
      expect(d.counts.courier).toBe(0);
    }
  });

  it('D415: إيقاف مندوب ثم فك إيقافه — المندوب وشركته في الحالتين', async () => {
    const people = { courier: courierUser, company: companyOwner };
    let before = await snap(people);
    const sus = await req('PATCH', `/couriers/${courierId}/suspend`, admin, {});
    expect([200, 201]).toContain(sus.status);
    let d = await delta(people, before);
    expect(d.counts).toEqual({ courier: 1, company: 1 });
    before = await snap(people);
    const uns = await req('PATCH', `/couriers/${courierId}/unsuspend`, admin, {});
    expect([200, 201]).toContain(uns.status);
    d = await delta(people, before);
    expect(d.counts).toEqual({ courier: 1, company: 1 });
    expect(d.titles.courier).toEqual(['اتفعّل حساب التوصيل من جديد']);
  });

  it('D417: markBookingPaid يصل موظف bookings.confirm_payment، وتقييم يصل فريق vendors.view', async () => {
    const bk = await req('POST', '/bookings/service', customer.token, {
      vendorId: eduVendor.id, productId: eduProduct.id,
      date: datePlus(40), timeSlot: '16:00', paymentMethod: 'instapay',
    });
    expect([200, 201]).toContain(bk.status);
    const people = { owner: eduOwner, bookPayEmp, customer };
    const before = await snap(people);
    const mp = await req('POST', `/bookings/${bk.body.id}/mark-paid`, customer.token, {
      receiptNumber: `R4G-BK-${bk.body.id.slice(0, 8)}`, amount: Number(bk.body.totalPrice),
    });
    expect([200, 201]).toContain(mp.status);
    const d = await delta(people, before);
    expect(d.counts.bookPayEmp).toBe(1);
    expect(d.counts.owner).toBe(1);

    const people2 = { owner: vendorOwner, reviewEmp, customer };
    const before2 = await snap(people2);
    const rv = await req('POST', '/reviews', customer.token, {
      vendorId: vendor.id, stars: 5, comment: 'خدمة ممتازة فجوات',
    });
    expect([200, 201]).toContain(rv.status);
    const d2 = await delta(people2, before2);
    expect(d2.counts).toEqual({ owner: 1, reviewEmp: 1, customer: 0 });
  });

  it('D418: إزالة عضو فريق بالأدمن تصل صاحب النشاط، وبالصاحب نفسه بلا نسخة فاعل', async () => {
    const victim = await freshCustomer('عضو مزال فجوات إشعارات اختبار');
    await inviteAndAccept(vendorOwner, vendor.id, victim, ['orders.view']);
    const team = await req('GET', `/vendors/${vendor.id}/team`, vendorOwner.token);
    const row = (team.body as any[]).find((m) => m.userId === victim.id);
    expect(row).toBeTruthy();
    const people = { owner: vendorOwner, victim };
    let before = await snap(people);
    const del = await req('DELETE', `/vendors/${vendor.id}/team/${row.id}`, admin);
    expect([200, 201]).toContain(del.status);
    let d = await delta(people, before);
    expect(d.counts).toEqual({ owner: 1, victim: 1 });

    const victim2 = await freshCustomer('عضو مزال بصاحبه فجوات اختبار');
    await inviteAndAccept(vendorOwner, vendor.id, victim2, ['orders.view']);
    const team2 = await req('GET', `/vendors/${vendor.id}/team`, vendorOwner.token);
    const row2 = (team2.body as any[]).find((m) => m.userId === victim2.id);
    const people2 = { owner: vendorOwner, victim: victim2 };
    before = await snap(people2);
    const del2 = await req('DELETE', `/vendors/${vendor.id}/team/${row2.id}`, vendorOwner.token);
    expect([200, 201]).toContain(del2.status);
    d = await delta(people2, before);
    expect(d.counts).toEqual({ owner: 0, victim: 1 });
  });

  it('D414/D419: تعليق نشاط ثم إعادة تفعيله — الصاحب وفريق payments.view', async () => {
    const people = { owner: vendorOwner, payEmp };
    let before = await snap(people);
    const sus = await req('POST', `/subscriptions/vendor/${vendor.id}/suspend`, admin, {});
    expect([200, 201]).toContain(sus.status);
    let d = await delta(people, before);
    expect(d.counts).toEqual({ owner: 1, payEmp: 1 });
    before = await snap(people);
    const re = await req('POST', `/subscriptions/vendor/${vendor.id}/reactivate`, admin, {});
    expect([200, 201]).toContain(re.status);
    d = await delta(people, before);
    expect(d.counts).toEqual({ owner: 1, payEmp: 1 });
    expect(d.titles.owner).toEqual(['رجع نشاطك يشتغل']);
  });

  it('D412: إلغاء طلب مدفوع — فريق orders.view وفريق refunds.view', async () => {
    const o = await req('POST', '/orders', customer.token, {
      vendorId: vendor.id, items: [{ productId: product.id, quantity: 1 }],
      deliveryType: 'delivery', paymentMethod: 'instapay', place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(o.status);
    const rc = await req('POST', `/orders/${o.body.id}/receipt`, customer.token, {
      method: 'instapay', receiptNumber: `R4G-${o.body.id.slice(0, 8)}`, amount: 60,
    });
    expect([200, 201]).toContain(rc.status);
    const cf = await req('POST', `/orders/${o.body.id}/confirm-receipt`, vendorOwner.token, {});
    expect([200, 201]).toContain(cf.status);
    const people = { owner: vendorOwner, full, refundEmp, customer };
    const before = await snap(people);
    const cx = await req('POST', `/orders/${o.body.id}/cancel`, customer.token, { reason: 'غيّرت رأيي فجوات' });
    expect([200, 201]).toContain(cx.status);
    const d = await delta(people, before);
    expect(d.counts.full).toBeGreaterThanOrEqual(1);
    expect(d.counts.refundEmp).toBe(1);
    expect(d.counts.customer).toBe(0);
  });
});
