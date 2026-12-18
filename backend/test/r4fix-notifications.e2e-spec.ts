// R4-D401..D408 (جولة 4 — فريق صلاحيات/إشعارات): مصفوفة مستلمي
// الإشعارات بالضبط — لا نسخة مرآة للفاعل، الموظف الشامل/موظف
// الحجوزات يصله ما يخص صلاحيته، صاحب النشاط/الشركة يأخذ نسخته،
// preparing يُشعر العميل والصاحب، واعتماد 0/0 إشعار واحد بلا دفع.
// HTTP حقيقي على $API_BASE بقاعدة مزروعة طازجة (نفس نمط idea1).
import { lettersOnlyName } from './letters-name';
interface ApiBody {
  code: unknown;
  courier: ApiBodyCourier;
  id: string;
  items: ApiBody;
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
type People = Record<string, VendorOwner>;
interface ApiBodyItem {
  id: string;
  orderId: string;
  slug: string;
  titleAr: string;
}
interface ApiBodyCourier {
  id: string;
}
function asArray(value: ApiBody): ApiBodyItem[];
function asArray<Item>(value: Item[]): Item[];
function asArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('expected an array response');
  return value as unknown[];
}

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
// دلتا الإشعارات الجديدة بالضبط لكل مراقب (بالمعرّفات، لا بالعدد الكلي).
async function snap(people: People) {
  const out: Record<string, Set<string>> = {};
  for (const [k, p] of Object.entries(people))
    out[k] = new Set(asArray(await bell(p.token)).map((n) => n.id));
  return out;
}
async function delta(people: People, before: Record<string, Set<string>>) {
  const counts: Record<string, number> = {};
  const titles: Record<string, string[]> = {};
  for (const [k, p] of Object.entries(people)) {
    const fresh = asArray(await bell(p.token)).filter(
      (n) => !before[k].has(n.id),
    );
    counts[k] = asArray(fresh).length;
    titles[k] = asArray(fresh).map((n) => n.titleAr);
  }
  return { counts, titles };
}
const datePlus = (days: number) =>
  new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);

describe('r4fix notifications D401-D408', () => {
  let admin = '';
  const cats: Record<string, string> = {};
  let vendorOwner!: VendorOwner;
  let vendor!: ApiBody;
  let product!: ApiBody;
  let eduOwner!: VendorOwner;
  let eduVendor!: ApiBody;
  let eduProduct!: ApiBody;
  let companyOwner!: VendorOwner;
  let companyVendor!: ApiBody;
  let customer!: VendorOwner;
  let rcpt!: VendorOwner;
  let full!: VendorOwner;
  let statusEmp!: VendorOwner;
  let bookEmp!: VendorOwner;
  let courierUser!: VendorOwner;
  let courierId = '';
  let confirmedOrderId = '';

  async function makeVendor(
    owner: VendorOwner,
    slug: string,
    name: string,
    withProduct = true,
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
        instapay: 'r4fix@instapay',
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
    let prod!: ApiBody;
    if (withProduct) {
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
          kind: 'product',
        },
      );
      expect([200, 201]).toContain(p.status);
      prod = p.body;
    }
    return { vendor: join.body, product: prod };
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
    const acc = await req(
      'POST',
      `/team-invitations/${inv.body.id}/accept`,
      emp.token,
      {},
    );
    expect([200, 201]).toContain(acc.status);
    return inv.body;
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
        receiptNumber: `R4N-${o.body.id.slice(0, 8)}-${seq++}`,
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
    vendorOwner = await freshCustomer('صاحب نشاط إشعارات رابعة اختبار');
    ({ vendor, product } = await makeVendor(
      vendorOwner,
      'pharmacies',
      'صيدلية إشعارات رابعة',
    ));
    eduOwner = await freshCustomer('صاحب مركز إشعارات رابعة اختبار');
    ({ vendor: eduVendor, product: eduProduct } = await makeVendor(
      eduOwner,
      'education',
      'مركز إشعارات رابعة',
    ));
    companyOwner = await freshCustomer('صاحب شركة إشعارات رابعة اختبار');
    ({ vendor: companyVendor } = await makeVendor(
      companyOwner,
      'transport',
      'شركة إشعارات رابعة',
      false,
    ));
    customer = await freshCustomer('زبون إشعارات رابعة اختبار توصيل');
    rcpt = await freshCustomer('موظف إيصالات إشعارات رابعة اختبار');
    full = await freshCustomer('موظف شامل إشعارات رابعة اختبار');
    statusEmp = await freshCustomer('موظف حالة إشعارات رابعة اختبار');
    bookEmp = await freshCustomer('موظف حجوزات إشعارات رابعة اختبار');
    await inviteAndAccept(vendorOwner, vendor.id, rcpt, [
      'orders.confirm_payment',
      'bookings.confirm_payment',
    ]);
    await inviteAndAccept(vendorOwner, vendor.id, full, [
      'orders.view',
      'orders.confirm_payment',
      'orders.update_status',
      'bookings.view',
    ]);
    await inviteAndAccept(vendorOwner, vendor.id, statusEmp, [
      'orders.view',
      'orders.update_status',
    ]);
    await inviteAndAccept(eduOwner, eduVendor.id, bookEmp, [
      'bookings.view',
      'bookings.cancel',
      'bookings.reschedule',
    ]);
    // مندوب شركة: دعوة + قبول + اعتماد مالك + إكمال ملف + إتاحة.
    courierUser = await freshCustomer('مندوب شركة إشعارات رابعة اختبار');
    const inv = await req(
      'POST',
      `/vendors/${companyVendor.id}/delivery-company/couriers`,
      companyOwner.token,
      {
        name: courierUser.name,
        phone: courierUser.phone,
        permissions: ['orders.view'],
      },
    );
    expect([200, 201]).toContain(inv.status);
    const acc = await req(
      'POST',
      `/team-invitations/${inv.body.id}/accept`,
      courierUser.token,
      {},
    );
    expect([200, 201]).toContain(acc.status);
    courierId = acc.body.courier.id;
    expect(courierId).toBeTruthy();
    const ap = await req('PATCH', `/couriers/${courierId}/approve`, admin, {});
    expect([200, 201]).toContain(ap.status);
    const prof = await req('PATCH', '/couriers/me', courierUser.token, {
      vehicleType: 'motorcycle',
      coverageAreas: ['ديرب نجم'],
      gpsAcknowledged: true,
    });
    expect([200, 201]).toContain(prof.status);
    const av = await req(
      'PATCH',
      '/couriers/me/availability',
      courierUser.token,
      { availability: 'available' },
    );
    expect([200, 201]).toContain(av.status);
  });

  it('D401: تأكيد إيصال بموظف — عميل+صاحب+شامل، وصفر للفاعل', async () => {
    const o = await orderWithReceipt();
    confirmedOrderId = o.id;
    const people = { owner: vendorOwner, rcpt, full, statusEmp, customer };
    const before = await snap(people);
    const cf = await req(
      'POST',
      `/orders/${o.id}/confirm-receipt`,
      rcpt.token,
      {},
    );
    expect([200, 201]).toContain(cf.status);
    const d = await delta(people, before);
    expect(d.counts).toEqual({
      owner: 1,
      rcpt: 0,
      full: 1,
      statusEmp: 0,
      customer: 1,
    });
  });

  it('D402: رفض إيصال بموظف — عميل+صاحب+شامل، وصفر للفاعل', async () => {
    const o = await orderWithReceipt();
    const people = { owner: vendorOwner, rcpt, full, statusEmp, customer };
    const before = await snap(people);
    const rj = await req('POST', `/orders/${o.id}/reject-receipt`, rcpt.token, {
      reason: 'المبلغ مش واصل',
    });
    expect([200, 201]).toContain(rj.status);
    const d = await delta(people, before);
    expect(d.counts).toEqual({
      owner: 1,
      rcpt: 0,
      full: 1,
      statusEmp: 0,
      customer: 1,
    });
  });

  it('D403/D412: preparing بموظف حالة — العميل والصاحب وموظف orders.view الشامل', async () => {
    const people = { owner: vendorOwner, rcpt, full, statusEmp, customer };
    const before = await snap(people);
    const st = await req(
      'PATCH',
      `/orders/${confirmedOrderId}/status`,
      statusEmp.token,
      { status: 'preparing', prepMinutes: 10 },
    );
    expect(st.status).toBe(200);
    const d = await delta(people, before);
    expect(d.counts).toEqual({
      owner: 1,
      rcpt: 0,
      full: 1,
      statusEmp: 0,
      customer: 1,
    });
  });

  it('D404: قبول مندوب شركة — الشركة والتاجر والعميل، وصفر للمندوب الفاعل', async () => {
    // الصيدليات دفع مقدّم فقط (COD يرجع 400) — طلب instapay بإيصال
    // وتأكيد صاحب النشاط ينشئ مهمة التوصيل، وباقي السيناريو كما هو.
    const o = await orderWithReceipt();
    const conf = await req(
      'POST',
      `/orders/${o.id}/confirm-receipt`,
      vendorOwner.token,
      {},
    );
    expect([200, 201]).toContain(conf.status);
    const pool = await req('GET', '/deliveries/pool', admin);
    const task = asArray(pool.body).find((t) => t.orderId === o.id)!;
    expect(task).toBeTruthy();
    const asg = await req(
      'POST',
      `/deliveries/${task.id}/assign`,
      vendorOwner.token,
      { courierId },
    );
    expect([200, 201]).toContain(asg.status);
    const people = {
      courier: courierUser,
      company: companyOwner,
      owner: vendorOwner,
      customer,
    };
    const before = await snap(people);
    const acc = await req(
      'POST',
      `/deliveries/${task.id}/accept`,
      courierUser.token,
      {},
    );
    expect([200, 201]).toContain(acc.status);
    const d = await delta(people, before);
    // العميل: قبول المندوب + كود الاستلام.
    expect(d.counts).toEqual({ courier: 0, company: 1, owner: 1, customer: 2 });
    expect(d.titles.company).toEqual(['تم قبول الطلب']);
  });

  it('D405/D406: تأكيد حجز بصاحبه ثم إلغاؤه بعميله — موظف الحجوزات في الحالتين', async () => {
    const bk = await req('POST', '/bookings/service', customer.token, {
      vendorId: eduVendor.id,
      productId: eduProduct.id,
      date: datePlus(30),
      timeSlot: '15:00',
      paymentMethod: 'instapay',
    });
    expect([200, 201]).toContain(bk.status);
    const rc = await req(
      'POST',
      `/bookings/${bk.body.id}/receipt`,
      customer.token,
      {
        method: 'instapay',
        receiptNumber: `R4N-BK-${bk.body.id.slice(0, 8)}`,
        amount: Number(bk.body.totalPrice),
      },
    );
    expect([200, 201]).toContain(rc.status);
    const people = { owner: eduOwner, bookEmp, customer };
    let before = await snap(people);
    const cf = await req(
      'POST',
      `/bookings/${bk.body.id}/confirm-receipt`,
      eduOwner.token,
      {},
    );
    expect([200, 201]).toContain(cf.status);
    let d = await delta(people, before);
    expect(d.counts).toEqual({ owner: 0, bookEmp: 1, customer: 1 });
    before = await snap(people);
    const cx = await req(
      'POST',
      `/bookings/${bk.body.id}/cancel`,
      customer.token,
      {},
    );
    expect([200, 201]).toContain(cx.status);
    d = await delta(people, before);
    // الصاحب: إلغاء + طلب استرداد؛ موظف الحجوزات: إلغاء؛ العميل الفاعل: صفر.
    expect(d.counts).toEqual({ owner: 2, bookEmp: 1, customer: 0 });
  });

  it('D407: قبول دعوة فريق — إشعار لصاحب النشاط فقط، وصفر للمدعو الفاعل', async () => {
    const invitee = await freshCustomer('مدعو إشعارات رابعة اختبار جديد');
    const inv = await req(
      'POST',
      `/vendors/${vendor.id}/team-invitations`,
      vendorOwner.token,
      {
        name: invitee.name,
        phone: invitee.phone,
        role: 'staff',
        permissions: ['orders.view'],
      },
    );
    expect([200, 201]).toContain(inv.status);
    const people = { owner: vendorOwner, invitee };
    const before = await snap(people);
    const acc = await req(
      'POST',
      `/team-invitations/${inv.body.id}/accept`,
      invitee.token,
      {},
    );
    expect([200, 201]).toContain(acc.status);
    const d = await delta(people, before);
    expect(d.counts).toEqual({ owner: 1, invitee: 0 });
  });

  it('D408: اعتماد 0/0 — إشعار موافقة واحد بالضبط وصفر إشعار دفع', async () => {
    const owner = await freshCustomer('صاحب صفر صفر إشعارات رابعة اختبار');
    const join = await req('POST', '/vendors', owner.token, {
      nameAr: 'نشاط صفر صفر إشعارات رابعة',
      categoryId: cats['pharmacies'],
      phone: owner.phone,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(join.status);
    const people = { owner };
    const before = await snap(people);
    const ap = await req('POST', `/vendors/${join.body.id}/approve`, admin, {
      categoryId: cats['pharmacies'],
      revenueModel: 'subscription',
      amountMonthly: 0,
      commissionPercent: 0,
    });
    expect([200, 201]).toContain(ap.status);
    const d = await delta(people, before);
    expect(d.counts).toEqual({ owner: 1 });
    expect(d.titles.owner).toEqual(['تم الموافقة على كونك تاجر']);
  });
});
