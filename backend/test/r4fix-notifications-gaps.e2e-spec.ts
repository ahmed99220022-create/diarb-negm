// R4-D411..D419 (جولة 4 — بقية فجوات G1..G9): حالات طلب صامتة،
// موظف صاحب صلاحية، شركة مندوب، إعادة تفعيل، رفض/فك إيقاف مندوب،
// اعتماد مدفوع واحد، markBookingPaid ووحدات بلا مرآة، إزالة عضو،
// payments.view (تصعيد العمولة للمفوَّض/المالك بس — بند 22 غير محسوم). دلتا معرّفات بالضبط لكل مراقب.
// HTTP حقيقي على $API_BASE بقاعدة مزروعة طازجة (نفس نمط r4fix).
import { lettersOnlyName } from './letters-name';
type ApiRow = {
  [key: string]: unknown;
  approveBody: ApiRow;
  body: string;
  booking: ApiRow;
  code: string;
  company: ApiRow;
  courier: ApiRow;
  customer: ApiRow;
  delEmp: number;
  deliveryCode: string;
  deliveryCodeSet: boolean;
  doctor: ApiRow;
  employee: ApiRow;
  entries: ApiRow[];
  etisalat: string;
  extras: ApiRow[];
  full: number;
  groupOrderIds: string[];
  handoverPending: boolean;
  id: string;
  items: ApiRow[];
  length: number;
  name: string;
  orange: string;
  order: ApiRow;
  orderId: string;
  owed: number;
  owner: ApiRow;
  ownerToken: string;
  patient: ApiRow;
  payEmp: number;
  phone: string;
  product: ApiRow;
  reviewEmp: number;
  slug: string;
  status: string;
  statusEmp: number;
  storageFailedPaths: string[];
  teamMemberships: ApiRow[];
  titleAr: string;
  token: string;
  totalPrice: number;
  user: ApiRow;
  userId: string;
  vendor: ApiRow;
  victim: number;
  vodafone: string;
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
  const body = (await res.json().catch(() => ({}))) as ApiRow;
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
async function snap(people: Record<string, ApiRow>) {
  const out: Record<string, Set<string>> = {};
  for (const [k, p] of Object.entries(people))
    out[k] = new Set((await bell(p.token)).map((n) => n.id));
  return out;
}
async function delta(
  people: Record<string, ApiRow>,
  before: Record<string, Set<string>>,
) {
  const counts: Record<string, number> = {};
  const titles: Record<string, string[]> = {};
  for (const [k, p] of Object.entries(people)) {
    const fresh = (await bell(p.token)).filter((n) => !before[k].has(n.id));
    counts[k] = fresh.length;
    titles[k] = fresh.map((n) => n.titleAr);
  }
  return { counts, titles };
}
const datePlus = (days: number) =>
  new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);

describe('r4fix notifications gaps D411-D419', () => {
  let admin = '';
  const cats: Record<string, string> = {};
  let vendorOwner: ApiRow;
  let vendor: ApiRow;
  let product: ApiRow;
  let eduOwner: ApiRow;
  let eduVendor: ApiRow;
  let eduProduct: ApiRow;
  let companyOwner: ApiRow;
  let companyVendor: ApiRow;
  let customer: ApiRow;
  let full: ApiRow;
  let statusEmp: ApiRow;
  let delEmp: ApiRow;
  let payEmp: ApiRow;
  let refundEmp: ApiRow;
  let bookPayEmp: ApiRow;
  let reviewEmp: ApiRow;
  let courierUser: ApiRow;
  let courierId = '';
  let courier2User: ApiRow;
  let courier2Id = '';

  async function makeVendor(
    owner: ApiRow,
    slug: string,
    name: string,
    withProduct = true,
  ): Promise<ApiRow> {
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
        instapay: 'r4gaps@instapay',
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
    let prod: ApiRow | undefined;
    if (withProduct) {
      const p = await req(
        'POST',
        `/vendors/${join.body.id}/products`,
        owner.token,
        {
          description: 'وصف منتج اختبار فجوات',
          nameAr: `منتج ${name}`,
          categoryId: cats[slug],
          price: 60,
          stock: 50,
          kind: 'product',
        },
      );
      expect([200, 201]).toContain(p.status);
      prod = p.body;
    }
    return { vendor: join.body, product: prod as ApiRow } as ApiRow;
  }
  async function inviteAndAccept(
    owner: ApiRow,
    vendorId: string,
    emp: ApiRow,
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
    const acc = await req(
      'POST',
      `/team-invitations/${inv.body.id}/accept`,
      emp.token,
      {},
    );
    expect([200, 201]).toContain(acc.status);
    return inv.body;
  }
  // الصيدليات دفع مقدّم فقط (COD يرجع 400 — نفس جذر D404 ودلتاه
  // 7f23390): طلب instapay + إيصال العميل، وتأكيد الإيصال هو خطوة
  // «التأكيد» الحقيقية هنا (ينشئ مهمة التوصيل). المصفوفات بعدها
  // كما هي بالضبط.
  async function prepaidOrder() {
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
        receiptNumber: `R4G-${o.body.id.slice(0, 8)}-${seq++}`,
        amount: 60,
      },
    );
    expect([200, 201]).toContain(rc.status);
    return o.body;
  }
  async function confirmPrepaid(orderId: string, token: string) {
    const cf = await req(
      'POST',
      `/orders/${orderId}/confirm-receipt`,
      token,
      {},
    );
    expect([200, 201]).toContain(cf.status);
    return cf;
  }

  beforeAll(async () => {
    admin = await ownerToken();
    const catsRes = await req('GET', '/categories', admin);
    for (const c of asRows(catsRes.body)) cats[c.slug] = c.id;
    vendorOwner = await freshCustomer('صاحب نشاط فجوات إشعارات اختبار');
    ({ vendor, product } = await makeVendor(
      vendorOwner,
      'pharmacies',
      'صيدلية فجوات إشعارات',
    ));
    // تجهيز فوري: الافتراضي prepMinutes=30 فيُحسب readyAt بعد
    // 30 دقيقة من إنشاء المهمة، وpicked_up قبلها 400 قصدًا
    // («الطلب ليس جاهزًا بعد» — بطاقة مهمة المندوب §5). نفس معالجة
    // finish-notifs-f32. عيب إعداد لا كود؛ المصفوفات كما هي.
    const prep0 = await req(
      'PATCH',
      `/vendors/${vendor.id}/prep`,
      vendorOwner.token,
      { prepMinutes: 0 },
    );
    expect([200, 201]).toContain(prep0.status);
    eduOwner = await freshCustomer('صاحب مركز فجوات إشعارات اختبار');
    ({ vendor: eduVendor, product: eduProduct } = await makeVendor(
      eduOwner,
      'education',
      'مركز فجوات إشعارات',
    ));
    companyOwner = await freshCustomer('صاحب شركة فجوات إشعارات اختبار');
    ({ vendor: companyVendor } = await makeVendor(
      companyOwner,
      'transport',
      'شركة فجوات إشعارات',
      false,
    ));
    customer = await freshCustomer('زبون فجوات إشعارات اختبار توصيل');
    full = await freshCustomer('موظف شامل فجوات إشعارات اختبار');
    statusEmp = await freshCustomer('موظف حالة فجوات إشعارات اختبار');
    delEmp = await freshCustomer('موظف توصيل فجوات إشعارات اختبار');
    payEmp = await freshCustomer('موظف مالي فجوات إشعارات اختبار');
    refundEmp = await freshCustomer('موظف استرداد فجوات إشعارات اختبار');
    bookPayEmp = await freshCustomer('موظف دفع حجوزات فجوات اختبار');
    reviewEmp = await freshCustomer('موظف تقييمات فجوات إشعارات اختبار');
    await inviteAndAccept(vendorOwner, vendor.id, full, [
      'orders.view',
      'orders.update_status',
      'orders.confirm_payment',
    ]);
    await inviteAndAccept(vendorOwner, vendor.id, statusEmp, [
      'orders.view',
      'orders.update_status',
      'orders.confirm_payment',
    ]);
    await inviteAndAccept(vendorOwner, vendor.id, delEmp, ['deliveries.view']);
    await inviteAndAccept(vendorOwner, vendor.id, payEmp, ['payments.view']);
    await inviteAndAccept(vendorOwner, vendor.id, refundEmp, ['refunds.view']);
    await inviteAndAccept(vendorOwner, vendor.id, reviewEmp, ['vendors.view']);
    await inviteAndAccept(eduOwner, eduVendor.id, bookPayEmp, [
      'bookings.confirm_payment',
    ]);
    // مندوبا شركة: من رفض مهمة لا تُعاد عليه أبدًا (R35 S10-D2:
    // إعادة الإسناد له 400 «المندوب رفض مهمة التوصيل دي»)، فإعادة
    // الإسناد في D412/D413 تروح لمندوب الشركة الثاني. عيب إعداد
    // لا كود؛ مصفوفات الشركة/الفريق كما هي بالضبط.
    async function addCompanyCourier(user: ApiRow) {
      const inv = await req(
        'POST',
        `/vendors/${companyVendor.id}/delivery-company/couriers`,
        companyOwner.token,
        {
          name: user.name,
          phone: user.phone,
          permissions: ['orders.view'],
        },
      );
      expect([200, 201]).toContain(inv.status);
      const acc = await req(
        'POST',
        `/team-invitations/${inv.body.id}/accept`,
        user.token,
        {},
      );
      expect([200, 201]).toContain(acc.status);
      const id = acc.body.courier.id;
      const ap = await req('PATCH', `/couriers/${id}/approve`, admin, {});
      expect([200, 201]).toContain(ap.status);
      const prof = await req('PATCH', '/couriers/me', user.token, {
        vehicleType: 'motorcycle',
        coverageAreas: ['ديرب نجم'],
        gpsAcknowledged: true,
      });
      expect([200, 201]).toContain(prof.status);
      const av = await req('PATCH', '/couriers/me/availability', user.token, {
        availability: 'available',
      });
      expect([200, 201]).toContain(av.status);
      return id;
    }
    courierUser = await freshCustomer('مندوب شركة فجوات إشعارات اختبار');
    courierId = await addCompanyCourier(courierUser);
    courier2User = await freshCustomer('مندوب شركة ثان فجوات إشعارات');
    courier2Id = await addCompanyCourier(courier2User);
  });

  it('D416: اعتماد اشتراك مدفوع = إشعار واحد، وعمولة فقط = إشعار واحد بلا دفع', async () => {
    const paidOwner = await freshCustomer('صاحب اعتماد مدفوع فجوات اختبار');
    const join = await req('POST', '/vendors', paidOwner.token, {
      nameAr: 'نشاط اعتماد مدفوع فجوات',
      categoryId: cats['pharmacies'],
      phone: paidOwner.phone,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(join.status);
    let people = { owner: paidOwner };
    let before = await snap(people);
    const ap = await req('POST', `/vendors/${join.body.id}/approve`, admin, {
      categoryId: cats['pharmacies'],
      revenueModel: 'subscription',
      amountMonthly: 100,
      commissionPercent: 5,
    });
    expect([200, 201]).toContain(ap.status);
    let d = await delta(people, before);
    expect(d.counts).toEqual({ owner: 1 });
    expect(d.titles.owner[0]).toContain('وافق على الشروط وادفع اشتراكك الأول');

    const commOwner = await freshCustomer('صاحب اعتماد عمولة فجوات اختبار');
    const join2 = await req('POST', '/vendors', commOwner.token, {
      nameAr: 'نشاط اعتماد عمولة فجوات',
      categoryId: cats['pharmacies'],
      phone: commOwner.phone,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(join2.status);
    people = { owner: commOwner };
    before = await snap(people);
    // عمولة فقط: بلا amountMonthly أصلًا — إرساله (حتى صفرًا) شرط
    // اشتراك متناقض يرفضه الاعتماد 400 قصدًا (R65)، كما في كل
    // السويتات المجاورة. عيب إعداد لا كود.
    const ap2 = await req('POST', `/vendors/${join2.body.id}/approve`, admin, {
      categoryId: cats['pharmacies'],
      revenueModel: 'commission',
      commissionPercent: 5,
    });
    expect([200, 201]).toContain(ap2.status);
    d = await delta(people, before);
    expect(d.counts).toEqual({ owner: 1 });
    expect(d.titles.owner[0]).toContain('راجع الشروط واضغط موافق');
  });

  it('D411/D412: تأكيد إيصال وتجهيز وwith_courier وon_way وnew وconfirmed بموظف — عميل+صاحب+شامل، صفر للفاعل', async () => {
    const o = await prepaidOrder();
    const people = { owner: vendorOwner, full, statusEmp, delEmp, customer };
    let before = await snap(people);
    // تأكيد الإيصال بموظف orders.confirm_payment: عميل «تم تأكيد
    // الدفع»، صاحب + شامل (قرار الإيصال)، delEmp مهمة التوصيل
    // الجديدة، والفاعل صفر — نفس مصفوفة تأكيد COD الأصلية.
    await confirmPrepaid(o.id, statusEmp.token);
    let d = await delta(people, before);
    expect(d.counts).toEqual({
      owner: 1,
      full: 1,
      statusEmp: 0,
      delEmp: 1,
      customer: 1,
    });

    // preparing (D411) — نفس المصفوفة، وdelEmp صفر لأن مهمة
    // التوصيل قائمة أصلًا. تدقيق تسلسل الطلب 2026-12-14: الرجوع
    // لـnew وwith_courier/on_way بلا مندوب مقبول بقوا 400 (مثبت
    // تحت)، فالمشي للخلف اللي كان هنا اتشال قصدًا.
    for (const status of ['preparing']) {
      before = await snap(people);
      const st = await req('PATCH', `/orders/${o.id}/status`, statusEmp.token, {
        status,
        prepMinutes: 0,
      });
      expect(st.status).toBe(200);
      d = await delta(people, before);
      expect(d.counts).toEqual({
        owner: 1,
        full: 1,
        statusEmp: 0,
        delEmp: 0,
        customer: 1,
      });
    }
    for (const status of ['new', 'with_courier', 'on_way']) {
      const st = await req('PATCH', `/orders/${o.id}/status`, statusEmp.token, {
        status,
        prepMinutes: 0,
      });
      expect(st.status).toBe(400);
    }
  });

  it('D412/D413: رفض مندوب شركة ثم قبول وخطوات وتسليم — الشركة وفريق التوصيل', async () => {
    const o = await prepaidOrder();
    await confirmPrepaid(o.id, vendorOwner.token);
    const pool = await req('GET', '/deliveries/pool', admin);
    const task = mustRow(
      asRows(asRows(pool.body)).find((t) => t.orderId === o.id),
    );
    expect(task).toBeTruthy();
    const asg = await req(
      'POST',
      `/deliveries/${task.id}/assign`,
      vendorOwner.token,
      { courierId },
    );
    expect([200, 201]).toContain(asg.status);

    let people = {
      courier: courierUser,
      company: companyOwner,
      owner: vendorOwner,
      delEmp,
      customer,
    };
    let before = await snap(people);
    const rj = await req(
      'POST',
      `/deliveries/${task.id}/reject`,
      courierUser.token,
      {},
    );
    expect([200, 201]).toContain(rj.status);
    let d = await delta(people, before);
    expect(Number(d.counts.company)).toBe(1);
    expect(d.counts.delEmp).toBe(1);
    expect(Number(d.counts.courier)).toBe(0);

    // إعادة إسناد لمندوب الشركة الثاني (الرافض لا تُعاد عليه
    // المهمة قصدًا — R35 S10-D2) وقبول ثم picked_up/on_way.
    // «courier» في المصفوفات التالية هو الفاعل الثاني؛ عدّات
    // الشركة/الفريق/الصاحب/العميل كما هي بالضبط.
    people = {
      courier: courier2User,
      company: companyOwner,
      owner: vendorOwner,
      delEmp,
      customer,
    };
    const asg2 = await req(
      'POST',
      `/deliveries/${task.id}/assign`,
      vendorOwner.token,
      { courierId: courier2Id },
    );
    expect([200, 201]).toContain(asg2.status);
    const acc = await req(
      'POST',
      `/deliveries/${task.id}/accept`,
      courier2User.token,
      {},
    );
    expect([200, 201]).toContain(acc.status);
    for (const status of ['picked_up', 'on_way']) {
      before = await snap(people);
      const st = await req(
        'PATCH',
        `/deliveries/${task.id}/status`,
        courier2User.token,
        { status },
      );
      expect([200, 201]).toContain(st.status);
      d = await delta(people, before);
      expect(Number(d.counts.company)).toBe(1);
      expect(d.counts.delEmp).toBe(1);
      expect(Number(d.counts.courier)).toBe(0);
    }

    // دلتا مراجعة D413: الوصول (طلب تأكيد بالكود) ثم اكتمال
    // التسليم بكود العميل — الشركة وفريق deliveries.view في
    // الخطوتين، والمندوب الفاعل/العميل المؤكِّد بلا نسخة زائدة.
    before = await snap(people);
    const arr = await req(
      'PATCH',
      `/deliveries/${task.id}/status`,
      courier2User.token,
      { status: 'delivered' },
    );
    expect([200, 201]).toContain(arr.status);
    expect(arr.body.handoverPending).toBe(true);
    d = await delta(people, before);
    expect(d.counts).toEqual({
      courier: 0,
      company: 1,
      owner: 1,
      delEmp: 1,
      customer: 1,
    });
    expect(d.titles.company).toEqual(['المندوب وصل للعميل']);

    const mine = await req('GET', '/deliveries/my-orders', customer.token);
    const myD = mustRow(
      asRows(asRows(mine.body)).find((x) => x.id === task.id),
    );
    expect(myD?.deliveryCodeSet).toBe(true);
    before = await snap(people);
    const confCode = await req(
      'POST',
      `/deliveries/${task.id}/confirm-code`,
      customer.token,
      { code: String(myD.deliveryCode) },
    );
    expect([200, 201]).toContain(confCode.status);
    expect(confCode.body.status).toBe('delivered');
    d = await delta(people, before);
    expect(d.counts).toEqual({
      courier: 0,
      company: 1,
      owner: 1,
      delEmp: 1,
      customer: 1,
    });
    expect(d.titles.company).toEqual(['اكتمل تسليم طلب']);
  });

  it('D415: إيقاف مندوب ثم فك إيقافه — المندوب وشركته في الحالتين', async () => {
    const people = { courier: courierUser, company: companyOwner };
    let before = await snap(people);
    const sus = await req('PATCH', `/couriers/${courierId}/suspend`, admin, {});
    expect([200, 201]).toContain(sus.status);
    let d = await delta(people, before);
    expect(d.counts).toEqual({ courier: 1, company: 1 });
    before = await snap(people);
    const uns = await req(
      'PATCH',
      `/couriers/${courierId}/unsuspend`,
      admin,
      {},
    );
    expect([200, 201]).toContain(uns.status);
    d = await delta(people, before);
    expect(d.counts).toEqual({ courier: 1, company: 1 });
    expect(d.titles.courier).toEqual(['اتفعّل حساب التوصيل من جديد']);
  });

  it('D417: markBookingPaid يصل موظف bookings.confirm_payment، وتقييم يصل فريق vendors.view', async () => {
    const bk = await req('POST', '/bookings/service', customer.token, {
      vendorId: eduVendor.id,
      productId: eduProduct.id,
      date: datePlus(40),
      timeSlot: '16:00',
      paymentMethod: 'instapay',
    });
    expect([200, 201]).toContain(bk.status);
    const people = { owner: eduOwner, bookPayEmp, customer };
    const before = await snap(people);
    const mp = await req(
      'POST',
      `/bookings/${bk.body.id}/mark-paid`,
      customer.token,
      {
        receiptNumber: `R4G-BK-${bk.body.id.slice(0, 8)}`,
        amount: Number(bk.body.totalPrice),
      },
    );
    expect([200, 201]).toContain(mp.status);
    const d = await delta(people, before);
    expect(Number(d.counts.bookPayEmp)).toBe(1);
    expect(Number(d.counts.owner)).toBe(1);

    // التقييم مشروط بمعاملة مكتملة مع النشاط (طلب مسلَّم) — طلب
    // D412/D413 المسلَّم فوق هو الشرط؛ من غيره 403 قصدًا
    // (NO_COMPLETED_TRANSACTION). عيب إعداد متسلسل من COD لا كود.
    const people2 = { owner: vendorOwner, reviewEmp, customer };
    const before2 = await snap(people2);
    const rv = await req('POST', '/reviews', customer.token, {
      vendorId: vendor.id,
      stars: 5,
      comment: 'خدمة ممتازة فجوات',
    });
    expect([200, 201]).toContain(rv.status);
    const d2 = await delta(people2, before2);
    expect(d2.counts).toEqual({ owner: 1, reviewEmp: 1, customer: 0 });
  });

  it('D418: إزالة عضو فريق بصاحب النشاط بلا نسخة فاعل، ومالك المنصة بره النطاق (أحمد 2026-12-11)', async () => {
    const victim = await freshCustomer('عضو مزال فجوات إشعارات اختبار');
    await inviteAndAccept(vendorOwner, vendor.id, victim, ['orders.view']);
    const team = await req(
      'GET',
      `/vendors/${vendor.id}/team`,
      vendorOwner.token,
    );
    const row = mustRow(
      asRows(asRows(team.body)).find((m) => m.userId === victim.id),
    );
    expect(row).toBeTruthy();
    const people = { owner: vendorOwner, victim };
    let before = await snap(people);
    // قاعدة أحمد (2026-12-11): سحب صلاحيات موظف التاجر للتاجر بس —
    // مالك المنصة نفسه ما يشيلش عضو فريق نشاط (403، بلا إشعارات).
    const delAdmin = await req(
      'DELETE',
      `/vendors/${vendor.id}/team/${row.id}`,
      admin,
    );
    expect(delAdmin.status).toBe(403);
    let d = await delta(people, before);
    expect(d.counts).toEqual({ owner: 0, victim: 0 });
    before = await snap(people);
    const del = await req(
      'DELETE',
      `/vendors/${vendor.id}/team/${row.id}`,
      vendorOwner.token,
    );
    expect([200, 201]).toContain(del.status);
    d = await delta(people, before);
    expect(d.counts).toEqual({ owner: 0, victim: 1 });

    const victim2 = await freshCustomer('عضو مزال بصاحبه فجوات اختبار');
    await inviteAndAccept(vendorOwner, vendor.id, victim2, ['orders.view']);
    const team2 = await req(
      'GET',
      `/vendors/${vendor.id}/team`,
      vendorOwner.token,
    );
    const row2 = mustRow(
      asRows(asRows(team2.body)).find((m) => m.userId === victim2.id),
    );
    const people2 = { owner: vendorOwner, victim: victim2 };
    before = await snap(people2);
    const del2 = await req(
      'DELETE',
      `/vendors/${vendor.id}/team/${row2.id}`,
      vendorOwner.token,
    );
    expect([200, 201]).toContain(del2.status);
    d = await delta(people2, before);
    expect(d.counts).toEqual({ owner: 0, victim: 1 });
  });

  it('D414/D419: تعليق نشاط ثم إعادة تفعيله — الصاحب وفريق payments.view', async () => {
    const people = { owner: vendorOwner, payEmp };
    let before = await snap(people);
    const sus = await req(
      'POST',
      `/subscriptions/vendor/${vendor.id}/suspend`,
      admin,
      {},
    );
    expect([200, 201]).toContain(sus.status);
    let d = await delta(people, before);
    expect(d.counts).toEqual({ owner: 1, payEmp: 1 });
    before = await snap(people);
    const re = await req(
      'POST',
      `/subscriptions/vendor/${vendor.id}/reactivate`,
      admin,
      {},
    );
    expect([200, 201]).toContain(re.status);
    d = await delta(people, before);
    expect(d.counts).toEqual({ owner: 1, payEmp: 1 });
    expect(d.titles.owner).toEqual(['رجع نشاطك يشتغل']);
  });

  it('D412: إلغاء طلب مدفوع — فريق orders.view وفريق refunds.view', async () => {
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
        receiptNumber: `R4G-${o.body.id.slice(0, 8)}`,
        amount: 60,
      },
    );
    expect([200, 201]).toContain(rc.status);
    const cf = await req(
      'POST',
      `/orders/${o.body.id}/confirm-receipt`,
      vendorOwner.token,
      {},
    );
    expect([200, 201]).toContain(cf.status);
    const people = { owner: vendorOwner, full, refundEmp, customer };
    const before = await snap(people);
    const cx = await req(
      'POST',
      `/orders/${o.body.id}/cancel`,
      customer.token,
      { reason: 'غيّرت رأيي فجوات' },
    );
    expect([200, 201]).toContain(cx.status);
    const d = await delta(people, before);
    expect(d.counts.full).toBeGreaterThanOrEqual(1);
    expect(Number(d.counts.refundEmp)).toBe(1);
    // العميل الفاعل يأخذ نسخة إلغاء واحدة قصدًا لا مرآة زائدة:
    // قاعدة الإشعارات 2026-12-08 (كل طرف يُنبَّه بما يخصه، وصف
    // الجرس سجل الإلغاء وطلب الاسترداد بقيمته) — finish-notifs
    // وfinish-notifs-f32 حالة (d) وr3fix-receipt-atomicity D128
    // تتوقعها بالضبط وخضراء في البوابة نفسها. التوقع صفر كان
    // الغلط؛ إصلاحه لواحد بعنوانه، لا إضعاف.
    expect(Number(d.counts.customer)).toBe(1);
    expect(d.titles.customer).toEqual(['تم إلغاء الطلب']);
  });

  it('D415 دلتا: رفض اعتماد مندوب شركة — المندوب وشركته', async () => {
    const rejUser = await freshCustomer('مندوب مرفوض فجوات إشعارات اختبار');
    const inv = await req(
      'POST',
      `/vendors/${companyVendor.id}/delivery-company/couriers`,
      companyOwner.token,
      {
        name: rejUser.name,
        phone: rejUser.phone,
        permissions: ['orders.view'],
      },
    );
    expect([200, 201]).toContain(inv.status);
    const acc = await req(
      'POST',
      `/team-invitations/${inv.body.id}/accept`,
      rejUser.token,
      {},
    );
    expect([200, 201]).toContain(acc.status);
    const people = { courier: rejUser, company: companyOwner };
    const before = await snap(people);
    const rj = await req(
      'PATCH',
      `/couriers/${acc.body.courier.id}/reject`,
      admin,
      {},
    );
    expect([200, 201]).toContain(rj.status);
    const d = await delta(people, before);
    expect(d.counts).toEqual({ courier: 1, company: 1 });
    expect(d.titles.courier).toEqual(['لم يُعتمد حساب التوصيل']);
  });

  it('D413 دلتا: قفل كود التسليم وفكّه — الشركة وفريق deliveries.view', async () => {
    const o = await prepaidOrder();
    await confirmPrepaid(o.id, vendorOwner.token);
    const pool = await req('GET', '/deliveries/pool', admin);
    const task = mustRow(
      asRows(asRows(pool.body)).find((t) => t.orderId === o.id),
    );
    expect(task).toBeTruthy();
    const asg = await req(
      'POST',
      `/deliveries/${task.id}/assign`,
      vendorOwner.token,
      { courierId },
    );
    expect([200, 201]).toContain(asg.status);
    const acc = await req(
      'POST',
      `/deliveries/${task.id}/accept`,
      courierUser.token,
      {},
    );
    expect([200, 201]).toContain(acc.status);
    for (const status of ['picked_up', 'on_way', 'delivered']) {
      const st = await req(
        'PATCH',
        `/deliveries/${task.id}/status`,
        courierUser.token,
        { status },
      );
      expect([200, 201]).toContain(st.status);
    }
    const mine = await req('GET', '/deliveries/my-orders', customer.token);
    const code = String(
      asRows(asRows(mine.body)).find((x) => x.id === task.id)?.deliveryCode,
    );
    expect(code).toMatch(/^[0-9]{6}$/);
    const wrongCode = code === '000000' ? '000001' : '000000';
    for (let i = 0; i < 4; i++) {
      const r = await req(
        'POST',
        `/deliveries/${task.id}/confirm-code`,
        customer.token,
        { code: wrongCode },
      );
      expect(r.status).toBe(400);
    }
    const people = {
      courier: courierUser,
      company: companyOwner,
      owner: vendorOwner,
      delEmp,
      customer,
    };
    let before = await snap(people);
    const fifth = await req(
      'POST',
      `/deliveries/${task.id}/confirm-code`,
      customer.token,
      { code: wrongCode },
    );
    expect(fifth.status).toBe(403);
    let d = await delta(people, before);
    expect(d.counts).toEqual({
      courier: 0,
      company: 1,
      owner: 1,
      delEmp: 1,
      customer: 0,
    });
    expect(d.titles.company).toEqual(['كود تسليم اتقفل بعد محاولات خاطئة']);

    before = await snap(people);
    const unlock = await req(
      'POST',
      `/deliveries/${task.id}/unlock-code`,
      admin,
      {},
    );
    expect([200, 201]).toContain(unlock.status);
    d = await delta(people, before);
    expect(d.counts).toEqual({
      courier: 0,
      company: 1,
      owner: 1,
      delEmp: 1,
      customer: 1,
    });
    expect(d.titles.company).toEqual(['اتفتح قفل كود التسليم']);

    // إتمام التسليم بالكود الجديد لتحرير المندوب.
    const mine2 = await req('GET', '/deliveries/my-orders', customer.token);
    const fresh = String(
      asRows(asRows(mine2.body)).find((x) => x.id === task.id)?.deliveryCode,
    );
    expect(fresh).toMatch(/^[0-9]{6}$/);
    const ok = await req(
      'POST',
      `/deliveries/${task.id}/confirm-code`,
      customer.token,
      { code: fresh },
    );
    expect([200, 201]).toContain(ok.status);
    expect(ok.body.status).toBe('delivered');
  });

  it('D419 دلتا: تجربة وتغيير رسوم ورفض/تأكيد إيصال وتمديد مهلة — الصاحب وفريق payments.view', async () => {
    const people = { owner: vendorOwner, payEmp };
    let before = await snap(people);
    const trial = await req(
      'POST',
      `/subscriptions/vendor/${vendor.id}/grant-trial`,
      admin,
      { days: 7 },
    );
    expect([200, 201]).toContain(trial.status);
    let d = await delta(people, before);
    expect(d.counts).toEqual({ owner: 1, payEmp: 1 });
    expect(d.titles.payEmp).toEqual(['بدأت فترة تجربة نشاطكم']);

    before = await snap(people);
    const fees = await req(
      'POST',
      `/subscriptions/vendor/${vendor.id}/change-fees`,
      admin,
      {
        amountMonthly: 50,
        commissionPercent: 0,
        revenueModel: 'subscription',
        effectiveDate: datePlus(30),
      },
    );
    expect([200, 201]).toContain(fees.status);
    d = await delta(people, before);
    expect(d.counts).toEqual({ owner: 1, payEmp: 1 });
    expect(d.titles.payEmp).toEqual(['رسوم جديدة لنشاطكم']);

    before = await snap(people);
    const agree = await req(
      'POST',
      `/subscriptions/vendor/${vendor.id}/agree-terms`,
      vendorOwner.token,
      {},
    );
    expect([200, 201]).toContain(agree.status);
    d = await delta(people, before);
    expect(Number(d.counts.owner)).toBe(1);
    expect(d.titles.owner).toEqual(['وافقت على الرسوم الجديدة']);

    const sub1 = await req(
      'POST',
      `/subscriptions/vendor/${vendor.id}/submit-receipt`,
      vendorOwner.token,
      { method: 'cash', amount: 50 },
    );
    expect([200, 201]).toContain(sub1.status);
    before = await snap(people);
    const rej = await req(
      'POST',
      `/subscriptions/receipts/${sub1.body.id}/reject`,
      admin,
      { reason: 'إيصال غير واضح فجوات' },
    );
    expect([200, 201]).toContain(rej.status);
    d = await delta(people, before);
    expect(d.counts).toEqual({ owner: 1, payEmp: 1 });
    expect(d.titles.payEmp).toEqual(['إيصال اشتراك نشاطكم لم يُعتمد']);

    const sub2 = await req(
      'POST',
      `/subscriptions/vendor/${vendor.id}/submit-receipt`,
      vendorOwner.token,
      { method: 'cash', amount: 50 },
    );
    expect([200, 201]).toContain(sub2.status);
    before = await snap(people);
    const confR = await req(
      'POST',
      `/subscriptions/receipts/${sub2.body.id}/confirm`,
      admin,
      { reason: 'تحقق' },
    );
    expect([200, 201]).toContain(confR.status);
    d = await delta(people, before);
    expect(d.counts).toEqual({ owner: 1, payEmp: 1 });
    expect(d.titles.payEmp).toEqual(['تم استلام دفع الرسوم الجديدة']);

    const view = await req('GET', `/subscriptions/vendor/${vendor.id}`, admin);
    expect(view.status).toBe(200);
    expect(view.body.id).toBeTruthy();
    before = await snap(people);
    const ext = await req(
      'POST',
      `/subscriptions/${view.body.id}/extend-grace`,
      admin,
      { days: 5 },
    );
    expect([200, 201]).toContain(ext.status);
    d = await delta(people, before);
    expect(d.counts).toEqual({ owner: 1, payEmp: 1 });
    expect(d.titles.payEmp).toEqual(['تم تمديد مهلة السداد']);
  });
});
