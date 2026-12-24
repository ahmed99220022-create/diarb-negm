// R4-D454 (G12b حالة 1) — ازدواج مرآة الإشعارات عند تركيب الأدوار،
// e2e HTTP على $API_BASE بقاعدة مزروعة طازجة:
//  1. شاهد ضبط: عميل عادي يطلب من نشاط له فريق — صاحب النشاط +1
//     صريح فقط، والموظف +1 نسخة فريق، والعميل +1 تأكيد استلام.
//  2. G12b-1 كاملة: العميل هو موظف النشاط (orders.view) ويطلب من
//     نشاطه — الصاحب +1 فقط (لا مرآة «تم استلام طلبك» فوق صريحه)،
//     والموظف/العميل +2 بدورين مشروعين (فريق + تأكيد عميل)،
//     والأدمن +1، وغير المشاركين صفر. الدلتا بمجموعة معرّفات الجرس
//     قبل/بعد لكل حساب.
//  3. بقية G12b: مهمة منصة داخلية (task) مسندة للموظف-الفريق تصل
//     الموظف +1 ولا تُمسخ لصاحب نشاطه (صفر).
//  4. مرآة مشروعة باقية: اعتماد مندوب شركة توصيل يصل المندوب،
//     وتصل شركته نسخة مرآة منه (mirroredForUserId = المندوب).
import { lettersOnlyName } from './letters-name';
// Typed view of the JSON bodies this suite reads over HTTP: each
// field it touches, in the shape it is used as. The index
// signature keeps untouched fields as plain JSON values.
interface ApiRow {
  [key: string]:
    string | number | boolean | null | ApiRow | ApiRow[] | string[];
  admin: ApiRow[];
  body: string;
  bystander: ApiRow[];
  code: string;
  company: ApiRow[];
  courier: ApiRow;
  data: ApiRow;
  deliveryCompany: string;
  employee: ApiRow;
  id: string;
  items: ApiRow[];
  mirroredForUserId: string;
  name: string;
  orderId: string;
  ordinary: ApiRow[];
  owner: ApiRow;
  phone: string;
  setTimeout: string;
  slug: string;
  status: string;
  taskId: string;
  titleAr: string;
  token: string;
  type: string;
  view: string;
}
interface Account {
  id: string;
  phone: string;
  token: string;
  name: string;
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
  return { status: res.status, body };
}
let seq = 0;
const freshPhone = () => `011${String(Date.now()).slice(-7)}${seq++ % 10}`;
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
  return (Array.isArray(r.body)
    ? r.body
    : (r.body.items ?? [])) as unknown as ApiRow[];
}
/** دلتا الجرس: الصفوف الجديدة فقط (بمعرّفها) منذ اللقطة. */
async function bellDelta(token: string, beforeIds: Set<string>) {
  return (await bell(token)).filter((n) => !beforeIds.has(n.id));
}
async function snapshot(accounts: Record<string, string>) {
  const out: Record<string, Set<string>> = {};
  for (const [name, token] of Object.entries(accounts)) {
    out[name] = new Set((await bell(token)).map((n) => n.id));
  }
  return out;
}
async function deltas(
  accounts: Record<string, string>,
  before: Record<string, Set<string>>,
) {
  const out: Record<string, ApiRow[]> = {};
  for (const [name, token] of Object.entries(accounts)) {
    out[name] = await bellDelta(token, before[name]);
  }
  return out;
}

describe('R4-D454 G12b mirror duplication (role combination)', () => {
  let admin = '';
  const cats: Record<string, string> = {};
  let vendorOwner: Account;
  let vendor: ApiRow;
  let product: ApiRow;
  let employee: Account;
  let ordinary: Account;
  let bystander: Account;
  let accounts: Record<string, string> = {};

  async function placeOrder(token: string) {
    // النشاط صيدلية، والصيدليات دفع مسبق فقط: الكاش عند الاستلام
    // مرفوض 400 على الخادم (R35 S9-D2) — فالدفع هنا إنستاباي
    // المسجل في بيانات دفع النشاط، زي سويت idea1.
    const o = await req('POST', '/orders', token, {
      vendorId: vendor.id,
      items: [{ productId: product.id, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'instapay',
      place: 'ديرب نجم',
    });
    if (![200, 201].includes(o.status)) {
      throw new Error(
        `placeOrder failed: ${o.status} ${JSON.stringify(o.body)}`,
      );
    }
    return o.body;
  }

  beforeAll(async () => {
    admin = await ownerToken();
    const catsRes = await req('GET', '/categories', admin);
    for (const c of catsRes.body as unknown as ApiRow[]) cats[c.slug] = c.id;
    expect(cats['pharmacies']).toBeTruthy();
    expect(cats['transport']).toBeTruthy();

    vendorOwner = await freshCustomer('صاحب نشاط اختبار مرآة الأدوار');
    const join = await req('POST', '/vendors', vendorOwner.token, {
      nameAr: 'صيدلية اختبار مرآة الأدوار',
      categoryId: cats['pharmacies'],
      phone: vendorOwner.phone,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
      paymentDetails: {
        wallets: { vodafone: '01044444444' },
        walletNames: { vodafone: 'صيدلية اختبار مرآة الأدوار' },
        instapay: 'g12b@instapay',
        instapayName: 'صيدلية اختبار مرآة الأدوار',
      },
    });
    expect([200, 201]).toContain(join.status);
    vendor = join.body;
    const ap = await req('POST', `/vendors/${vendor.id}/approve`, admin, {
      categoryId: cats['pharmacies'],
      revenueModel: 'subscription',
      amountMonthly: 0,
      commissionPercent: 0,
    });
    expect([200, 201]).toContain(ap.status);
    const p = await req(
      'POST',
      `/vendors/${vendor.id}/products`,
      vendorOwner.token,
      {
        description: 'وصف منتج اختبار مرآة',
        nameAr: 'منتج اختبار مرآة الأدوار',
        categoryId: cats['pharmacies'],
        price: 60,
        stock: 50,
        kind: 'product',
      },
    );
    expect([200, 201]).toContain(p.status);
    product = p.body;

    employee = await freshCustomer('موظف عميل اختبار مرآة الأدوار');
    ordinary = await freshCustomer('عميل عادي اختبار مرآة الأدوار');
    bystander = await freshCustomer('غير مشارك اختبار مرآة الأدوار');
    const inv = await req(
      'POST',
      `/vendors/${vendor.id}/team-invitations`,
      vendorOwner.token,
      {
        name: employee.name,
        phone: employee.phone,
        role: 'staff',
        permissions: ['orders.view'],
      },
    );
    expect([200, 201]).toContain(inv.status);
    const acc = await req(
      'POST',
      `/team-invitations/${inv.body.id}/accept`,
      employee.token,
      {},
    );
    expect([200, 201]).toContain(acc.status);

    accounts = {
      owner: vendorOwner.token,
      employee: employee.token,
      admin,
      ordinary: ordinary.token,
      bystander: bystander.token,
    };
  });

  it('شاهد ضبط: عميل عادي يطلب — الصاحب +1 صريح فقط بلا مرآة', async () => {
    const before = await snapshot(accounts);
    const order = await placeOrder(ordinary.token);
    const d = await deltas(accounts, before);
    // صاحب النشاط: نسخة واحدة صريحة عن الطلب.
    expect(d.owner).toHaveLength(1);
    expect(d.owner[0].type).toBe('order');
    expect(d.owner[0].titleAr).toContain('طلب جديد');
    expect(d.owner[0].data?.orderId).toBe(order.id);
    expect(d.owner[0].data?.mirroredForUserId ?? null).toBeNull();
    // الموظف: نسخة فريق واحدة. العميل: تأكيد استلام واحد.
    expect(d.employee).toHaveLength(1);
    expect(d.employee[0].titleAr).toContain('طلب جديد');
    expect(d.ordinary).toHaveLength(1);
    expect(d.ordinary[0].titleAr).toContain('تم استلام طلبك');
    expect(d.admin).toHaveLength(1);
    expect(d.bystander).toHaveLength(0);
  });

  it('G12b-1: العميل موظف عند النشاط ويطلب منه — الصاحب +1 لا +2، والموظف +2 بدورين', async () => {
    const before = await snapshot(accounts);
    const order = await placeOrder(employee.token);
    const d = await deltas(accounts, before);
    // قلب العيب: قبل الإصلاح كان الصاحب +2 (صريح + مرآة تأكيد
    // العميل بنص «هنبلّغك» وmirroredForUserId للموظف).
    expect(d.owner).toHaveLength(1);
    expect(d.owner[0].type).toBe('order');
    expect(d.owner[0].titleAr).toContain('طلب جديد');
    expect(d.owner[0].data?.orderId).toBe(order.id);
    expect(d.owner[0].data?.mirroredForUserId ?? null).toBeNull();
    expect(d.owner.some((n) => n.titleAr.includes('تم استلام طلبك'))).toBe(
      false,
    );
    // الموظف/العميل: نسختان مشروعان بدورين مختلفين.
    expect(d.employee).toHaveLength(2);
    expect(
      d.employee.filter((n) => n.titleAr.includes('طلب جديد')),
    ).toHaveLength(1);
    expect(
      d.employee.filter((n) => n.titleAr.includes('تم استلام طلبك')),
    ).toHaveLength(1);
    expect(d.employee.every((n) => n.data?.orderId === order.id)).toBe(true);
    // بقية الحسابات: الأدمن نسخته الصريحة فقط، وغير المشاركين صفر.
    expect(d.admin).toHaveLength(1);
    expect(d.admin[0].data?.mirroredForUserId ?? null).toBeNull();
    expect(d.ordinary).toHaveLength(0);
    expect(d.bystander).toHaveLength(0);
  });

  it('بقية G12b: مهمة منصة داخلية للموظف-الفريق لا تُمسخ لصاحب نشاطه', async () => {
    // Internal tasks are platform-team only: the vendor employee must
    // also hold a platform tasks.manage grant to be assignable.
    const role = await req('POST', '/admin/roles', admin, {
      name: `g12b-tasks-${Date.now()}`,
      description: 'g12b task assignee probe',
      permissions: ['tasks.manage', 'notifications.view'],
    });
    expect([200, 201]).toContain(role.status);
    const asg = await req(
      'POST',
      `/admin/users/${employee.id}/assign-role`,
      admin,
      { customRoleId: role.body.id },
    );
    expect([200, 201]).toContain(asg.status);
    const before = await snapshot(accounts);
    const t = await req('POST', '/tasks', admin, {
      sourceType: 'ops_issue',
      titleAr: 'مهمة منصة اختبار مرآة الأدوار',
      assigneeId: employee.id,
    });
    expect([200, 201]).toContain(t.status);
    const d = await deltas(accounts, before);
    expect(
      d.employee.filter(
        (n) => n.type === 'task' && n.data?.taskId === t.body.id,
      ),
    ).toHaveLength(1);
    expect(d.owner).toHaveLength(0);
    expect(d.ordinary).toHaveLength(0);
    expect(d.bystander).toHaveLength(0);
  });

  it('مرآة مشروعة باقية: اعتماد مندوب شركة يصل شركته نسخة مرآة', async () => {
    const companyOwner = await freshCustomer('صاحب شركة اختبار مرآة الأدوار');
    const join = await req('POST', '/vendors', companyOwner.token, {
      nameAr: 'شركة توصيل اختبار مرآة الأدوار',
      categoryId: cats['transport'],
      phone: companyOwner.phone,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(join.status);
    const companyVendor = join.body;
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
    expect(ap.body.deliveryCompany).toBeTruthy();

    const courierUser = await freshCustomer('مندوب شركة اختبار مرآة الأدوار');
    const invite = await req(
      'POST',
      `/vendors/${companyVendor.id}/delivery-company/couriers`,
      companyOwner.token,
      {
        name: courierUser.name,
        phone: courierUser.phone,
        permissions: ['orders.view'],
      },
    );
    expect([200, 201]).toContain(invite.status);
    const accept = await req(
      'POST',
      `/team-invitations/${invite.body.id}/accept`,
      courierUser.token,
      {},
    );
    expect([200, 201]).toContain(accept.status);
    const courierId = accept.body.courier.id;
    expect(courierId).toBeTruthy();

    const before = await snapshot({
      company: companyOwner.token,
      courier: courierUser.token,
    });
    const approve = await req(
      'PATCH',
      `/couriers/${courierId}/approve`,
      admin,
      {},
    );
    expect([200, 201]).toContain(approve.status);
    const d = await deltas(
      { company: companyOwner.token, courier: courierUser.token },
      before,
    );
    // المندوب أخذ إشعار اعتماده، وشركته أخذت مرآته المشروعة.
    expect(
      d.courier.some(
        (n) => n.type === 'courier' && n.titleAr.includes('اعتماد'),
      ),
    ).toBe(true);
    const mirrored = d.company.filter(
      (n) => n.data?.mirroredForUserId === courierUser.id,
    );
    expect(mirrored).toHaveLength(1);
    expect(mirrored[0].type).toBe('courier');
  });
});
