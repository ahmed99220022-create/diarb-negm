// فكرة 2 (أحمد 2026-12-10) — شركات التوصيل والمناديب، e2e HTTP على
// $API_BASE بقاعدة مزروعة طازجة (نفس نمط courier-affiliation-billing).
// «الشركة هتسجل كعميل وتطلب تكون تاجر والمندوب هيسجل كعميل عادي
// والشركة تضيفه لها جوه التطبيق انه موظف تابع لها ويعمل نفس المطلوب
// ونفس الاشعارات .. لكن لو عميل طلب يكون مندوب بس هو مش تابع لشركة
// فدا يكون مندوب حر ... له كشفه المنفصل وذمة مالية منفصلة».
//  1. الشركة: عميل → طلب تاجر قسم النقل والتوصيل → اعتماد المالك
//     ينشئ/يربط صف الشركة بالنشاط؛ محاسبتها محاسبة النشاط (فوترة
//     شركة منفصلة فوقها مرفوضة 400).
//  2. بحث آمن بالاسم الكامل + الموبايل معًا بالظبط (واحد غلط = لا
//     نتيجة، والنتيجة الاسم بس) ثم دعوة معلّقة: لا تفعيل قبل قبول
//     العميل؛ القبول ينشئ سجل المندوب بانتظار اعتماد المالك وانتماء
//     ظاهر وصف فريق بالصلاحيات المعروضة، وإشعارات للطرفين.
//  3. مندوب الشركة يشتغل نفس الشغل: مجمّع، مراحل صارمة بلا تخطي،
//     «تم التسليم» طلب وكود العميل هو التأكيد — وكشفه الشخصي بانتمائه.
//  4. المندوب الحر: انتماء «حر»، كشف منفصل (أجوره + نقدية COD
//     بحوزته ذمته)، وما يدخلش كشف أي شركة.
//  5. الشركة تشيل مندوبها فيرجع حرًا ويوصله إشعار؛ وحرّاس: صاحب
//     نشاط تاني 403، نشاط مش نقل 400، خطف مندوب شركة تانية 409.
import { lettersOnlyName } from './letters-name';
type ApiRow = {
  [key: string]: unknown;
  affiliationLabel: string;
  affiliationSource: string;
  amount: number;
  approveBody: ApiRow;
  billable: boolean;
  body: string;
  booking: ApiRow;
  cashHeldOwed: number;
  code: string;
  commission: ApiRow;
  companies: ApiRow[];
  company: ApiRow;
  companyFees: number;
  companyId: string;
  courier: ApiRow;
  courierId: string;
  couriers: ApiRow[];
  customer: ApiRow;
  data: ApiRow;
  deliveredCount: number;
  deliveryCode: string;
  deliveryCompany: ApiRow;
  deliveryWork: ApiRow;
  doctor: ApiRow;
  dueFromUs: ApiRow;
  dueToUs: ApiRow;
  employee: ApiRow;
  entries: ApiRow[];
  etisalat: string;
  extras: ApiRow[];
  fee: number;
  feesEarned: number;
  found: boolean;
  freelance: ApiRow[];
  freelanceFees: number;
  gpsAcknowledged: boolean;
  groupOrderIds: string[];
  handoverPending: boolean;
  id: string;
  items: ApiRow[];
  kind: string;
  length: number;
  mirroredForUserId: string;
  name: string | null;
  nameAr: string;
  orange: string;
  order: ApiRow;
  orderId: string;
  owed: number;
  owner: ApiRow;
  ownerToken: string;
  ownerUserId: string;
  patient: ApiRow;
  pendingInvitations: ApiRow[];
  permissions: string[];
  phone: string;
  product: ApiRow;
  revenueModel: unknown;
  role: string;
  slug: string;
  status: string;
  storageFailedPaths: string[];
  task: ApiRow;
  teamMemberships: ApiRow[];
  titleAr: string;
  token: string;
  total: number;
  totals: ApiRow;
  type: string;
  user: ApiRow;
  userId: string;
  vendor: ApiRow;
  vendorId: string;
  vendors: ApiRow[];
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
  const body = (await res.json().catch(() => ({}))) as ApiRow;
  return { status: res.status, body: body };
}
let seq = 0;
const freshPhone = () => `010${String(Date.now()).slice(-8, -1)}${seq++ % 10}`;
async function ownerToken() {
  const r = await req('POST', '/auth/login', undefined, {
    phone: '01000000000',
    password: process.env.OWNER_PASSWORD,
  });
  expect([200, 201]).toContain(r.status);
  return r.body.token;
}
async function seedLogin(phone: string) {
  const r = await req('POST', '/auth/login', undefined, {
    phone,
    password: process.env.SEED_DEFAULT_PASSWORD,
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
  return { id: r.body.id, phone, token: v.body.token } as ApiRow;
}
async function bellTypes(token: string) {
  const r = await req('GET', '/notifications?limit=100', token);
  expect(r.status).toBe(200);
  const rows = Array.isArray(r.body) ? asRows(r.body) : (r.body.items ?? []);
  return asRows(rows);
}
async function deliverOne(
  admin: string,
  courierToken: string,
  courierId: string,
) {
  const vendors = await req('GET', '/vendors', admin);
  const vendor = mustRow(
    asRows(asRows(vendors.body)).find((v) =>
      String(v.nameAr).includes('الشيف'),
    ),
  );
  const prods = await req('GET', `/vendors/${vendor.id}/products`, admin);
  const product = mustRow(
    asRows(asRows(prods.body)).find((p) => String(p.nameAr).includes('فراخ')),
  );
  const customer = await freshCustomer('زبون اختبار فكرة اثنين توصيل');
  const vTok = await seedLogin('01000000001');
  const order = await req('POST', '/orders', customer.token, {
    vendorId: vendor.id,
    items: [{ productId: product.id, quantity: 1 }],
    deliveryType: 'delivery',
    paymentMethod: 'cash_on_delivery',
    place: 'ديرب نجم',
  });
  expect([200, 201]).toContain(order.status);
  const conf = await req('PATCH', `/orders/${order.body.id}/status`, vTok, {
    status: 'confirmed',
    prepMinutes: 0,
  });
  expect([200, 201]).toContain(conf.status);
  const pool = await req('GET', '/deliveries/pool', admin);
  const task = mustRow(
    asRows(asRows(pool.body)).find((d) => d.orderId === order.body.id),
  );
  expect(task).toBeTruthy();
  const asg = await req('POST', `/deliveries/${task.id}/assign`, vTok, {
    courierId,
  });
  expect([200, 201]).toContain(asg.status);
  const ok = await req('POST', `/deliveries/${task.id}/accept`, courierToken);
  expect([200, 201]).toContain(ok.status);
  // مرحلة متخطاة مرفوضة: on_way قبل picked_up.
  const skip = await req(
    'PATCH',
    `/deliveries/${task.id}/status`,
    courierToken,
    { status: 'on_way' },
  );
  expect(skip.status).toBeGreaterThanOrEqual(400);
  for (const st of ['picked_up', 'on_way']) {
    const step = await req(
      'PATCH',
      `/deliveries/${task.id}/status`,
      courierToken,
      { status: st },
    );
    expect([200, 201]).toContain(step.status);
    expect(step.body.status).toBe(st);
  }
  const del = await req(
    'PATCH',
    `/deliveries/${task.id}/status`,
    courierToken,
    { status: 'delivered' },
  );
  expect([200, 201]).toContain(del.status);
  expect(del.body.handoverPending).toBe(true);
  expect(del.body.status).toBe('on_way');
  const mine = await req('GET', '/deliveries/my-orders', customer.token);
  const myD = mustRow(asRows(asRows(mine.body)).find((d) => d.id === task.id));
  const conf2 = await req(
    'POST',
    `/deliveries/${task.id}/confirm-code`,
    customer.token,
    { code: String(myD.deliveryCode) },
  );
  expect([200, 201]).toContain(conf2.status);
  expect(conf2.body.status).toBe('delivered');
  return { task, fee: Number(task.fee), order: order.body };
}

describe('idea2 delivery companies + couriers (Ahmed 2026-12-10)', () => {
  let admin = '';
  const cats: Record<string, string> = {};
  const tag = `i2${Date.now()}`;
  let companyOwner: ApiRow;
  let companyVendor: ApiRow;
  let company: ApiRow;
  let courierUser: ApiRow;
  let courierId = '';

  beforeAll(async () => {
    admin = await ownerToken();
    const catsRes = await req('GET', '/categories', admin);
    for (const c of asRows(catsRes.body)) cats[c.slug] = c.id;
    expect(cats['transport']).toBeTruthy();
  });

  it('(1) الشركة تسجل كعميل وتطلب تكون تاجر نقل وتوصيل — الاعتماد يربط صف الشركة', async () => {
    companyOwner = await freshCustomer('صاحب شركة اختبار فكرة اثنين');
    const join = await req('POST', '/vendors', companyOwner.token, {
      nameAr: `شركة توصيل فكرة٢ ${tag}`,
      categoryId: cats['transport'],
      phone: companyOwner.phone,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(join.status);
    expect(join.body.status).toBe('pending');
    companyVendor = join.body;
    // قبل الاعتماد: إدارة المناديب مرفوضة.
    const early = await req(
      'GET',
      `/vendors/${companyVendor.id}/delivery-company`,
      companyOwner.token,
    );
    expect(early.status).toBe(400);
    const ap = await req(
      'POST',
      `/vendors/${companyVendor.id}/approve`,
      admin,
      {
        categoryId: cats['transport'],
        revenueModel: 'subscription',
        amountMonthly: 300,
        commissionPercent: 0,
      },
    );
    expect([200, 201]).toContain(ap.status);
    expect(ap.body.vendor.status).toBe('approved');
    company = ap.body.deliveryCompany;
    expect(company).toBeTruthy();
    expect(company.vendorId).toBe(companyVendor.id);
    expect(company.ownerUserId).toBe(companyOwner.id);
    expect(company.revenueModel ?? null).toBeNull();
    // R1-D302: الشركة المرتبطة تُفوتر بعمولة أجرة التوصيل بشروط
    // الشركة (ضبطها مسموح)، واشتراكها الشهري صفر دائمًا لأن
    // اشتراكها هو اشتراك النشاط — ضبط اشتراك >0 مرفوض.
    const dbl = await req(
      'PATCH',
      `/admin/delivery-companies/${company.id}`,
      admin,
      {
        revenueModel: 'commission',
        commissionPercent: 10,
      },
    );
    expect([200, 201]).toContain(dbl.status);
    const subDbl = await req(
      'PATCH',
      `/admin/delivery-companies/${company.id}`,
      admin,
      {
        revenueModel: 'subscription',
        subscriptionAmountMonthly: 100,
      },
    );
    expect(subDbl.status).toBe(400);
    const view = await req(
      'GET',
      `/vendors/${companyVendor.id}/delivery-company`,
      companyOwner.token,
    );
    expect(view.status).toBe(200);
    expect(view.body.company.id).toBe(company.id);
    expect(view.body.couriers).toEqual([]);
  });

  it('(2) بحث بالاسم الكامل + الموبايل معًا بالظبط، دعوة معلّقة، ولا تفعيل قبل القبول', async () => {
    courierUser = await freshCustomer('مندوب شركة اختبار فكرة اثنين');
    const search = (name: string, phone: string) =>
      req(
        'POST',
        `/vendors/${companyVendor.id}/delivery-company/search`,
        companyOwner.token,
        { name, phone },
      );
    // اسم صح + رقم غلط = لا نتيجة؛ رقم صح + اسم غلط/ناقص = لا نتيجة.
    expect(
      (await search('مندوب شركة اختبار فكرة اثنين', '01099999999')).body,
    ).toEqual({ found: false, name: null });
    expect((await search('مندوب شركة', courierUser.phone)).body.found).toBe(
      false,
    );
    expect((await search('اسم غلط تمامًا', courierUser.phone)).body.found).toBe(
      false,
    );
    // واحد لوحده مرفوض أصلًا.
    const onlyPhone = await req(
      'POST',
      `/vendors/${companyVendor.id}/delivery-company/search`,
      companyOwner.token,
      { phone: courierUser.phone },
    );
    expect(onlyPhone.status).toBe(400);
    const onlyName = await req(
      'POST',
      `/vendors/${companyVendor.id}/delivery-company/search`,
      companyOwner.token,
      { name: 'مندوب شركة اختبار فكرة اثنين' },
    );
    expect(onlyName.status).toBe(400);
    // الاتنين صح = يطلع، والاسم بس في العرض (لا معرّف ولا رقم).
    const hit = await search('مندوب شركة اختبار فكرة اثنين', courierUser.phone);
    expect(hit.status).toBe(200);
    // Privacy hardening: exact-match search confirms existence with
    // a masked name only (no full name/id/phone leak).
    expect(hit.body).toEqual({
      found: true,
      name: 'مندوب ش…',
    } as ApiRow);
    // دعوة بصلاحيات جانب التاجر؛ أكواد المنصة مرفوضة عند الكتابة
    // (refunds.execute بقت قابلة للمنح لموظف النشاط 2026-12-15).
    const badPerm = await req(
      'POST',
      `/vendors/${companyVendor.id}/delivery-company/couriers`,
      companyOwner.token,
      {
        name: 'مندوب شركة اختبار فكرة اثنين',
        phone: courierUser.phone,
        permissions: ['admin.reports'],
      },
    );
    expect(badPerm.status).toBe(400);
    const invite = await req(
      'POST',
      `/vendors/${companyVendor.id}/delivery-company/couriers`,
      companyOwner.token,
      {
        name: 'مندوب شركة اختبار فكرة اثنين',
        phone: courierUser.phone,
        permissions: ['orders.view'],
      },
    );
    expect([200, 201]).toContain(invite.status);
    expect(invite.body.status).toBe('pending');
    expect(invite.body.role).toBe('courier');
    const invitationId = invite.body.id;
    // قبل القبول: لا سجل مندوب، لا صف فريق، لا انتماء.
    const meBefore = await req('GET', '/couriers/me', courierUser.token);
    expect(meBefore.body?.id ?? null).toBeNull();
    const teamBefore = await req(
      'GET',
      `/vendors/${companyVendor.id}/team`,
      companyOwner.token,
    );
    expect(
      asRows(asRows(teamBefore.body)).some((m) => m.userId === courierUser.id),
    ).toBe(false);
    const viewBefore = await req(
      'GET',
      `/vendors/${companyVendor.id}/delivery-company`,
      companyOwner.token,
    );
    expect(viewBefore.body.couriers).toEqual([]);
    expect(viewBefore.body.pendingInvitations).toHaveLength(1);
    // إشعار الدعوة وصل المدعو؛ ودعواتي المعلّقة تظهر له.
    const bellInvite = await bellTypes(courierUser.token);
    expect(bellInvite.some((n) => n.type === 'team_invitation')).toBe(true);
    const mine = await req('GET', '/team-invitations/mine', courierUser.token);
    expect(asRows(asRows(mine.body)).some((i) => i.id === invitationId)).toBe(
      true,
    );
    // غريب ما يردش على دعوة غيره.
    const stranger = await freshCustomer('غريب دعوة اختبار فكرة اثنين');
    const denied = await req(
      'POST',
      `/team-invitations/${invitationId}/accept`,
      stranger.token,
      {},
    );
    expect(denied.status).toBe(403);
    // القبول يفعّل: سجل مندوب بانتظار اعتماد المالك + انتماء ظاهر.
    const accept = await req(
      'POST',
      `/team-invitations/${invitationId}/accept`,
      courierUser.token,
      {},
    );
    expect([200, 201]).toContain(accept.status);
    expect(accept.body.status).toBe('accepted');
    courierId = accept.body.courier.id;
    expect(accept.body.courier.status).toBe('pending_approval');
    expect(accept.body.courier.companyId).toBe(company.id);
    expect(accept.body.courier.affiliationLabel).toBe(
      `شركة توصيل فكرة٢ ${tag}`,
    );
    expect(accept.body.courier.affiliationSource).toBe('company');
    // إشعار القبول وصل الشركة.
    const ownerBell = await bellTypes(companyOwner.token);
    expect(ownerBell.some((n) => n.type === 'team_invitation')).toBe(true);
    // موظف في فريق النشاط بالصلاحيات المعروضة بالظبط.
    const team = await req(
      'GET',
      `/vendors/${companyVendor.id}/team`,
      companyOwner.token,
    );
    const row = asRows(asRows(team.body)).find(
      (m) => m.userId === courierUser.id,
    );
    expect(row?.role).toBe('courier');
    expect(row?.permissions).toEqual(['orders.view']);
    // الشركة تضبط صلاحياته بكامل حريتها ضمن جانب التاجر.
    const setPerms = await req(
      'PATCH',
      `/vendors/${companyVendor.id}/delivery-company/couriers/${courierId}/permissions`,
      companyOwner.token,
      {
        permissions: ['orders.view', 'deliveries.view'],
      },
    );
    expect([200, 201]).toContain(setPerms.status);
    expect(setPerms.body.permissions).toEqual([
      'orders.view',
      'deliveries.view',
    ]);
    // refunds.execute قابلة للمنح لمندوب الشركة من صاحبها (2026-12-15)
    // — وبعدين ترجع لصلاحيات الشغل عشان باقي الاختبارات.
    const grantRefund = await req(
      'PATCH',
      `/vendors/${companyVendor.id}/delivery-company/couriers/${courierId}/permissions`,
      companyOwner.token,
      {
        permissions: ['orders.view', 'deliveries.view', 'refunds.execute'],
      },
    );
    expect([200, 201]).toContain(grantRefund.status);
    expect(grantRefund.body.permissions).toContain('refunds.execute');
    const restorePerms = await req(
      'PATCH',
      `/vendors/${companyVendor.id}/delivery-company/couriers/${courierId}/permissions`,
      companyOwner.token,
      {
        permissions: ['orders.view', 'deliveries.view'],
      },
    );
    expect([200, 201]).toContain(restorePerms.status);
    const badSet = await req(
      'PATCH',
      `/vendors/${companyVendor.id}/delivery-company/couriers/${courierId}/permissions`,
      companyOwner.token,
      {
        permissions: ['admin.reports'],
      },
    );
    expect(badSet.status).toBe(400);
    // المندوب ما يفكّش انتماء الشركة بنفسه.
    const self = await req('PATCH', '/couriers/me', courierUser.token, {
      companyId: null,
      company: null,
    });
    expect(self.status).toBe(400);
    // اعتماد المالك + إكمال البيانات (إقرار GPS بنفسه) + إتاحة.
    const ap = await req('PATCH', `/couriers/${courierId}/approve`, admin, {});
    expect([200, 201]).toContain(ap.status);
    const prof = await req('PATCH', '/couriers/me', courierUser.token, {
      vehicleType: 'motorcycle',
      coverageAreas: ['ديرب نجم'],
      gpsAcknowledged: true,
    });
    expect([200, 201]).toContain(prof.status);
    expect(prof.body.gpsAcknowledged).toBe(true);
    expect(prof.body.affiliationLabel).toBe(`شركة توصيل فكرة٢ ${tag}`);
    const av = await req(
      'PATCH',
      '/couriers/me/availability',
      courierUser.token,
      { availability: 'available' },
    );
    expect([200, 201]).toContain(av.status);
  });

  it('(3) مندوب الشركة يشتغل نفس الشغل — مراحل صارمة وكود عميل — وكشفه بانتمائه', async () => {
    const { fee, order } = await deliverOne(
      admin,
      courierUser.token,
      courierId,
    );
    const st = await req('GET', '/couriers/me/statement', courierUser.token);
    expect(st.status).toBe(200);
    expect(Boolean(st.body.courier.freelance)).toBe(false);
    expect(st.body.courier.affiliationLabel).toBe(`شركة توصيل فكرة٢ ${tag}`);
    expect(st.body.totals.deliveredCount).toBe(1);
    expect(st.body.totals.feesEarned).toBeCloseTo(fee, 2);
    // نقدية COD بحوزته ذمة عليه (مال التاجر، بلا أجر التوصيل).
    expect(st.body.totals.cashHeldOwed).toBeCloseTo(Number(order.total), 2);
    // صاحب الشركة يقرأ كشف مندوبه؛ غريب لا.
    const byCompany = await req(
      'GET',
      `/couriers/${courierId}/statement`,
      companyOwner.token,
    );
    expect(byCompany.status).toBe(200);
    const stranger = await freshCustomer('غريب اختبار فكرة اثنين توصيل');
    const denied = await req(
      'GET',
      `/couriers/${courierId}/statement`,
      stranger.token,
    );
    expect(denied.status).toBe(403);
    // إشعارات مزدوجة: إشعار شغل المندوب وصل الشركة نسخة منه.
    const ownerBell = await bellTypes(companyOwner.token);
    const mirrored = ownerBell.filter(
      (n) => n.data?.mirroredForUserId === courierUser.id,
    );
    expect(mirrored.length).toBeGreaterThanOrEqual(1);
    expect(
      mirrored.every(
        (n) =>
          n.type === 'delivery' ||
          n.type === 'courier' ||
          n.type === 'courier_company' ||
          n.type === 'team',
      ),
    ).toBe(true);
    // تقارير الشركة المالية: شغل مندوبها ينعكس بأرقام كشفه نفسها.
    const companyReport = await req(
      'GET',
      '/finance/report',
      companyOwner.token,
    );
    expect(companyReport.status).toBe(200);
    const dwCompany = mustRow(
      companyReport.body.deliveryWork.companies.find(
        (c) => c.companyId === company.id,
      ),
    );
    expect(dwCompany).toBeTruthy();
    expect(dwCompany.totals.deliveredCount).toBe(1);
    expect(dwCompany.totals.feesEarned).toBeCloseTo(fee, 2);
    expect(dwCompany.totals.cashHeldOwed).toBeCloseTo(Number(order.total), 2);
    expect(dwCompany.couriers[0].feesEarned).toBeCloseTo(
      st.body.totals.feesEarned,
      2,
    );
    const vendorAccount = await req(
      'GET',
      `/finance/vendor-account?vendorId=${companyVendor.id}`,
      companyOwner.token,
    );
    expect(vendorAccount.status).toBe(200);
    const va = mustRow(
      vendorAccount.body.vendors.find((v) => v.vendorId === companyVendor.id),
    );
    expect(va.deliveryWork.totals.feesEarned).toBeCloseTo(fee, 2);
    expect(va.deliveryWork.totals.cashHeldOwed).toBeCloseTo(
      Number(order.total),
      2,
    );
    // مستحقات الشركة: نقدية COD بحوزة مندوبها ظاهرة لها.
    const receivables = await req(
      'GET',
      '/finance/receivables',
      companyOwner.token,
    );
    expect(receivables.status).toBe(200);
    const cod = asRows([
      ...(receivables.body.dueToUs?.items ?? []),
      ...(receivables.body.dueFromUs?.items ?? []),
    ]).filter((i) => i.kind === 'delivery_company');
    expect(
      cod.some((i) => Math.abs(Number(i.amount) - Number(order.total)) < 0.01),
    ).toBe(true);
  });

  it('(4) المندوب الحر: «حر» ظاهرة وكشف منفصل، وما يدخلش كشف شركة', async () => {
    const free = await freshCustomer('مندوب حر اختبار فكرة اثنين');
    const join = await req('POST', '/couriers/join-request', free.token, {
      detail: 'حر',
      gpsAcknowledged: true,
      companyId: null,
    });
    expect([200, 201]).toContain(join.status);
    expect(join.body.affiliationLabel).toBe('حر');
    const ap = await req(
      'PATCH',
      `/couriers/${join.body.id}/approve`,
      admin,
      {},
    );
    expect([200, 201]).toContain(ap.status);
    await req('PATCH', '/couriers/me', free.token, {
      vehicleType: 'motorcycle',
      coverageAreas: ['ديرب نجم'],
    });
    await req('PATCH', '/couriers/me/availability', free.token, {
      availability: 'available',
    });
    const { fee, order } = await deliverOne(admin, free.token, join.body.id);
    const st = await req('GET', '/couriers/me/statement', free.token);
    expect(st.status).toBe(200);
    expect(Boolean(st.body.courier.freelance)).toBe(true);
    expect(st.body.courier.affiliationLabel).toBe('حر');
    expect(st.body.totals.deliveredCount).toBe(1);
    expect(st.body.totals.feesEarned).toBeCloseTo(fee, 2);
    expect(st.body.totals.cashHeldOwed).toBeCloseTo(Number(order.total), 2);
    // R1-D302: كشف الشركة المرتبطة قابل للفوترة بعمولة الأجرة،
    // وتوصيلة الحر مش فيها أصلًا.
    const billing = await req(
      'GET',
      `/admin/delivery-companies/${company.id}/billing`,
      admin,
    );
    expect(billing.status).toBe(200);
    expect(billing.body.billable).toBe(true);
    const orderLines = asRows(billing.body.commission?.orders);
    expect(orderLines.some((l: ApiRow) => l.courierId === join.body.id)).toBe(
      false,
    );
    // تقرير المالك: الحر في قسمه المنفصل بأرقام كشفه، وشغل الشركة
    // في قسمها — والمجاميع تطابق مجموع القسمين.
    const ownerReport = await req('GET', '/finance/report', admin);
    expect(ownerReport.status).toBe(200);
    const dw = ownerReport.body.deliveryWork;
    const freeRow = mustRow(
      dw.freelance.find((r) => r.courierId === join.body.id),
    );
    expect(freeRow).toBeTruthy();
    expect(freeRow.feesEarned).toBeCloseTo(fee, 2);
    expect(freeRow.cashHeldOwed).toBeCloseTo(Number(order.total), 2);
    const compRow = mustRow(
      dw.companies.find((c) => c.companyId === company.id),
    );
    expect(compRow.totals.deliveredCount).toBe(1);
    expect(dw.totals.feesEarned).toBeCloseTo(
      dw.totals.companyFees + dw.totals.freelanceFees,
      2,
    );
    expect(dw.totals.companyFees).toBeGreaterThanOrEqual(
      compRow.totals.feesEarned,
    );
    // تقرير المندوب الحر نفسه (finance/report بنطاقه) يطابق كشفه.
    const freeReport = await req('GET', '/finance/report', free.token);
    expect(freeReport.status).toBe(200);
    expect(freeReport.body.deliveryWork.totals.feesEarned).toBeCloseTo(fee, 2);
    expect(freeReport.body.deliveryWork.totals.cashHeldOwed).toBeCloseTo(
      Number(order.total),
      2,
    );
  });

  it('(5) حرّاس: نشاط تاني 403، قسم غير النقل 400، خطف مندوب شركة 409', async () => {
    const other = await freshCustomer('صاحب نشاط تاني اختبار اثنين');
    const denied = await req(
      'GET',
      `/vendors/${companyVendor.id}/delivery-company`,
      other.token,
    );
    expect(denied.status).toBe(403);
    // نشاط مطعم معتمَد مش شركة توصيل.
    const restOwner = await freshCustomer('صاحب مطعم اختبار فكرة اثنين');
    const join = await req('POST', '/vendors', restOwner.token, {
      nameAr: `مطعم فكرة٢ ${tag}`,
      categoryId: cats['restaurants'],
      phone: restOwner.phone,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.75,
      lng: 31.45,
    });
    const ap = await req('POST', `/vendors/${join.body.id}/approve`, admin, {
      categoryId: cats['restaurants'],
      revenueModel: 'subscription',
      amountMonthly: 500,
      commissionPercent: 0,
    });
    expect([200, 201]).toContain(ap.status);
    expect(ap.body.deliveryCompany ?? null).toBeNull();
    const notCompany = await req(
      'GET',
      `/vendors/${join.body.id}/delivery-company`,
      restOwner.token,
    );
    expect(notCompany.status).toBe(400);
    // شركة تانية تحاول تخطف مندوب الشركة الأولى.
    const co2Owner = await freshCustomer('صاحب شركة تانية اختبار اثنين');
    const join2 = await req('POST', '/vendors', co2Owner.token, {
      nameAr: `شركة توصيل تانية فكرة٢ ${tag}`,
      categoryId: cats['transport'],
      phone: co2Owner.phone,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.75,
      lng: 31.45,
    });
    const ap2 = await req('POST', `/vendors/${join2.body.id}/approve`, admin, {
      categoryId: cats['transport'],
      revenueModel: 'subscription',
      amountMonthly: 300,
      commissionPercent: 0,
    });
    expect([200, 201]).toContain(ap2.status);
    const steal = await req(
      'POST',
      `/vendors/${join2.body.id}/delivery-company/couriers`,
      co2Owner.token,
      {
        name: 'مندوب شركة اختبار فكرة اثنين',
        phone: courierUser.phone,
      },
    );
    expect(steal.status).toBe(409);
  });

  it('(6) الشركة تشيل مندوبها — يرجع حرًا، إشعار، وكشفه يفضل بتاعه', async () => {
    const rm = await req(
      'DELETE',
      `/vendors/${companyVendor.id}/delivery-company/couriers/${courierId}`,
      companyOwner.token,
    );
    expect([200, 201]).toContain(rm.status);
    expect(rm.body.affiliationLabel).toBe('حر');
    expect(rm.body.companyId ?? null).toBeNull();
    const bell = await bellTypes(courierUser.token);
    // نسخة courier_company واحدة بالضبط: إشعار الإزالة. الثانية
    // القديمة («بقيت مندوبًا تابعًا لشركة توصيل» عند قبول الدعوة)
    // حُذفت قصدًا في R4-D407 (لا مرآة للمدعو الفاعل عن قبوله) —
    // التوقع ≥2 بقايا ما قبل D407، لا عيب منتج.
    const companyNotes = bell.filter((n) => n.type === 'courier_company');
    expect(companyNotes).toHaveLength(1);
    expect(companyNotes[0].titleAr).toBe('تمت إزالتك من شركة توصيل');
    const team = await req(
      'GET',
      `/vendors/${companyVendor.id}/team`,
      companyOwner.token,
    );
    expect(
      asRows(asRows(team.body)).some(
        (m) => m.userId === courierUser.id && m.role === 'courier',
      ),
    ).toBe(false);
    const st = await req('GET', '/couriers/me/statement', courierUser.token);
    expect(Boolean(st.body.courier.freelance)).toBe(true);
    expect(st.body.totals.deliveredCount).toBe(1);
    // إزالة تانية: مش تابع لها خلاص.
    const again = await req(
      'DELETE',
      `/vendors/${companyVendor.id}/delivery-company/couriers/${courierId}`,
      companyOwner.token,
    );
    expect(again.status).toBe(404);
  });
});
