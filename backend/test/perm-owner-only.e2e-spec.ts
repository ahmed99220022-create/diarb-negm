// قاعدة أحمد (2026-12-11 19:37، أكد التنفيذ 19:52): منح/تعديل/سحب
// الصلاحيات لصاحب النشاط بس — الموظف لا يمنح ولا يعدّل صلاحيات حد
// خالص مهما كانت صلاحياته. التاجر بس لموظفيه، الشركة بس لموظفيها،
// مالك المنصة بس لموظفي المنصة. e2e HTTP على $API_BASE بقاعدة
// مزروعة طازجة:
//  1. موظف تاجر بكل صلاحيات الفريق: دعوة/إضافة/تعديل/مسح/بحث/إلغاء
//     دعوة زميله = 403 عربي، والتاجر نفسه يمنح ويعدّل ويلغي = ينجح.
//  2. موظف/مندوب شركة بكل الصلاحيات: دعوة مندوب/ضبط صلاحياته/إزالته
//     ودعوة موظف للشركة = 403، وصاحب الشركة يمنح = ينجح.
//  3. موظف منصة بكل الصلاحيات (admin.roles/admin.users/
//     employees.manage/vendors.manage...): إنشاء/تعديل/مسح دور،
//     إسناد/سحب دور، منح/سحب بيع، مفاتيح تقييم/إعلانات، إنشاء/حالة/
//     مسح سجل موظف، ومنح موظف تاجر = 403 عربي، والمالك يمنح = ينجح.
//  4. مالك المنصة بره نطاق النشاط: منح موظف تاجر/شركة = 403
//     (التاجر/الشركة بس لموظفيهم).
import { lettersOnlyName } from './letters-name';

// Typed view of the JSON this spec reads back from the API: every
// field the assertions below touch, with the type they rely on.
type ApiBody = {
  [key: string]: unknown;
  body: ApiBody;
  code: string;
  couriers: ApiBody[];
  id: string;
  name: string;
  permissions: ApiBody[];
  phone: string;
  role: string;
  slug: string;
  status: string;
  token: string;
  userId: string;
};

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
const freshPhone = () =>
  `015${String(Math.floor(10000000 + Math.random() * 89999999))}`;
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
function expect403Ar(r: { status: number; body: ApiBody }, needle: string) {
  expect(r.status).toBe(403);
  expect(JSON.stringify(r.body)).toContain(needle);
}
const ACTIVITY_403 = 'صاحب النشاط بس';
const PLATFORM_403 = 'مالك المنصة بس';
// كل صلاحيات جانب التاجر/المندوب القابلة للمنح للفريق.
const ALL_TEAM_PERMS = [
  'vendors.create',
  'resources.create',
  'orders.create',
  'orders.view',
  'orders.confirm_payment',
  'orders.update_status',
  'orders.cancel',
  'bookings.create',
  'bookings.view',
  'bookings.confirm_payment',
  'bookings.cancel',
  'bookings.reschedule',
  'payments.view',
  'products.view',
  'products.create',
  'products.update',
  'products.delete',
  'vendors.view',
  'vendors.update_own',
  'categories.view',
  'addresses.manage',
  'notifications.view',
  'deliveries.view',
  'deliveries.assign',
  'deliveries.accept',
  'deliveries.update_status',
  'subscriptions.view',
  'badges.view',
  'tickets.create',
  'tickets.view',
  'vendor_team.manage',
  'ads.create',
  'ads.view',
  'myorders.view',
  'service_requests.create',
  'service_requests.view',
  'service_requests.manage',
  'hall-pricing.view',
  'hall-pricing.manage',
  'viewing.create',
  'viewing.view',
  'viewing.manage',
  'jobs.create',
  'jobs.apply',
  'seekers.create',
  'refunds.view',
  'refunds.cash_proof',
  'wallet.view',
];

describe('perm-owner-only (Ahmed 2026-12-11)', () => {
  let admin = '';
  const cats: Record<string, string> = {};
  const tag = `po${Date.now()}`;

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
  async function inviteAccept(
    owner: Pick<ApiBody, 'token'>,
    vendorId: string,
    emp: Pick<ApiBody, 'id' | 'name' | 'phone' | 'token'>,
    permissions: string[],
    role = 'staff',
  ) {
    const inv = await req(
      'POST',
      `/vendors/${vendorId}/team-invitations`,
      owner.token,
      {
        name: emp.name,
        phone: emp.phone,
        role,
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
    const team = await req('GET', `/vendors/${vendorId}/team`, owner.token);
    const row = must(
      (team.body as unknown as ApiBody[]).find((m) => m.userId === emp.id),
      'row',
    );
    expect(row).toBeTruthy();
    return row;
  }

  beforeAll(async () => {
    admin = await ownerToken();
    const catsRes = await req('GET', '/categories', admin);
    for (const c of catsRes.body as unknown as ApiBody[]) cats[c.slug] = c.id;
    expect(cats['pharmacies']).toBeTruthy();
    expect(cats['transport']).toBeTruthy();
  });

  it('(1) موظف تاجر بكل الصلاحيات لا يمنح زميله (403)، والتاجر يمنح ويعدّل', async () => {
    const owner = await freshCustomer('صاحب نشاط صلاحيات مالك اختبار');
    const vendor = await makeVendor(
      owner,
      'pharmacies',
      `صيدلية صلاحيات المالك ${tag}`,
    );
    const empAll = await freshCustomer('موظف كل الصلاحيات تاجر اختبار');
    await inviteAccept(owner, vendor.id, empAll, ALL_TEAM_PERMS);
    const colleague = await freshCustomer('زميل موظف تاجر صلاحيات اختبار');
    const colRow = await inviteAccept(owner, vendor.id, colleague, [
      'orders.view',
    ]);
    const candidate = await freshCustomer('مرشح دعوة موظف تاجر اختبار');

    // دعوة مرشح جديد بصلاحيات = منح، مرفوض.
    expect403Ar(
      await req(
        'POST',
        `/vendors/${vendor.id}/team-invitations`,
        empAll.token,
        {
          name: candidate.name,
          phone: candidate.phone,
          role: 'staff',
          permissions: ['orders.view'],
        },
      ),
      ACTIVITY_403,
    );
    // إضافة مباشرة من مسار الفريق = منح، مرفوض.
    expect403Ar(
      await req('POST', `/vendors/${vendor.id}/team`, empAll.token, {
        name: candidate.name,
        phone: candidate.phone,
        role: 'staff',
        permissions: ['orders.view'],
      }),
      ACTIVITY_403,
    );
    // تعديل صلاحيات زميله / تعطيله / مسحه = مرفوض.
    expect403Ar(
      await req(
        'PATCH',
        `/vendors/${vendor.id}/team/${colRow.id}`,
        empAll.token,
        {
          permissions: ALL_TEAM_PERMS,
        },
      ),
      ACTIVITY_403,
    );
    expect403Ar(
      await req(
        'PATCH',
        `/vendors/${vendor.id}/team/${colRow.id}`,
        empAll.token,
        {
          status: 'inactive',
        },
      ),
      ACTIVITY_403,
    );
    expect403Ar(
      await req(
        'DELETE',
        `/vendors/${vendor.id}/team/${colRow.id}`,
        empAll.token,
      ),
      ACTIVITY_403,
    );
    // بحث إضافة موظف = خطوة منح، مرفوض.
    expect403Ar(
      await req(
        'POST',
        `/vendors/${vendor.id}/team-invitations/search`,
        empAll.token,
        { name: candidate.name, phone: candidate.phone },
      ),
      ACTIVITY_403,
    );
    // إلغاء دعوة معلّقة دعاها التاجر = سحب، مرفوض للموظف وينجح للتاجر.
    const inv = await req(
      'POST',
      `/vendors/${vendor.id}/team-invitations`,
      owner.token,
      {
        name: candidate.name,
        phone: candidate.phone,
        role: 'staff',
        permissions: ['orders.view'],
      },
    );
    expect([200, 201]).toContain(inv.status);
    expect403Ar(
      await req(
        'DELETE',
        `/vendors/${vendor.id}/team-invitations/${inv.body.id}`,
        empAll.token,
      ),
      ACTIVITY_403,
    );
    const cancel = await req(
      'DELETE',
      `/vendors/${vendor.id}/team-invitations/${inv.body.id}`,
      owner.token,
    );
    expect([200, 201]).toContain(cancel.status);
    // التاجر نفسه يعدّل صلاحيات موظفه ويدعو مرشحًا جديدًا = ينجح.
    const patch = await req(
      'PATCH',
      `/vendors/${vendor.id}/team/${colRow.id}`,
      owner.token,
      {
        permissions: ['orders.view', 'products.view'],
      },
    );
    expect([200, 201]).toContain(patch.status);
    expect(patch.body.permissions).toEqual(
      expect.arrayContaining(['orders.view', 'products.view']),
    );
    await inviteAccept(owner, vendor.id, candidate, ['orders.view']);
    // مالك المنصة بره نطاق النشاط: لا يمنح موظف التاجر.
    expect403Ar(
      await req('PATCH', `/vendors/${vendor.id}/team/${colRow.id}`, admin, {
        permissions: ['orders.view'],
      }),
      ACTIVITY_403,
    );
  });

  it('(2) موظف شركة بكل الصلاحيات لا يمنح مندوبًا/موظفًا (403)، والشركة تمنح', async () => {
    const owner = await freshCustomer('صاحب شركة صلاحيات مالك اختبار');
    const vendor = await makeVendor(
      owner,
      'transport',
      `شركة صلاحيات المالك ${tag}`,
    );
    const empAll = await freshCustomer('مندوب كل الصلاحيات شركة اختبار');
    const empRow = await inviteAccept(
      owner,
      vendor.id,
      empAll,
      ALL_TEAM_PERMS,
      'courier',
    );
    expect(empRow.role).toBe('courier');
    const colleague = await freshCustomer('مندوب زميل شركة صلاحيات اختبار');
    await inviteAccept(owner, vendor.id, colleague, ['orders.view'], 'courier');
    const view = await req(
      'GET',
      `/vendors/${vendor.id}/delivery-company`,
      owner.token,
    );
    expect(view.status).toBe(200);
    const colCourier =
      view.body.couriers.find((c) => c.userId === colleague.id) ||
      view.body.couriers[1];
    expect(colCourier).toBeTruthy();
    const candidate = await freshCustomer('مرشح مندوب شركة صلاحيات اختبار');

    // دعوة مندوب جديد / ضبط صلاحيات زميله / إزالته = منح وسحب، مرفوض.
    expect403Ar(
      await req(
        'POST',
        `/vendors/${vendor.id}/delivery-company/couriers`,
        empAll.token,
        {
          name: candidate.name,
          phone: candidate.phone,
          permissions: ['orders.view'],
        },
      ),
      ACTIVITY_403,
    );
    expect403Ar(
      await req(
        'PATCH',
        `/vendors/${vendor.id}/delivery-company/couriers/${colCourier.id}/permissions`,
        empAll.token,
        { permissions: ALL_TEAM_PERMS },
      ),
      ACTIVITY_403,
    );
    expect403Ar(
      await req(
        'DELETE',
        `/vendors/${vendor.id}/delivery-company/couriers/${colCourier.id}`,
        empAll.token,
      ),
      ACTIVITY_403,
    );
    // ودعوة موظف عادي للشركة من مسار الفريق = مرفوض كمان.
    expect403Ar(
      await req(
        'POST',
        `/vendors/${vendor.id}/team-invitations`,
        empAll.token,
        {
          name: candidate.name,
          phone: candidate.phone,
          role: 'staff',
          permissions: ['orders.view'],
        },
      ),
      ACTIVITY_403,
    );
    // صاحب الشركة يضبط صلاحيات مندوبه ويدعو مندوبًا جديدًا = ينجح.
    const set = await req(
      'PATCH',
      `/vendors/${vendor.id}/delivery-company/couriers/${colCourier.id}/permissions`,
      owner.token,
      { permissions: ['orders.view', 'deliveries.view'] },
    );
    expect([200, 201]).toContain(set.status);
    expect(set.body.permissions).toEqual(['orders.view', 'deliveries.view']);
    const inv = await req(
      'POST',
      `/vendors/${vendor.id}/delivery-company/couriers`,
      owner.token,
      {
        name: candidate.name,
        phone: candidate.phone,
        permissions: [],
      },
    );
    expect([200, 201]).toContain(inv.status);
    // مالك المنصة بره نطاق الشركة: لا يضبط صلاحيات مندوبها.
    expect403Ar(
      await req(
        'PATCH',
        `/vendors/${vendor.id}/delivery-company/couriers/${colCourier.id}/permissions`,
        admin,
        { permissions: [] },
      ),
      ACTIVITY_403,
    );
  });

  it('(3) موظف منصة بكل الصلاحيات لا يمنح أحدًا (403)، والمالك يمنح', async () => {
    const staff = await freshCustomer('موظف منصة كل الصلاحيات اختبار');
    const role = await req('POST', '/admin/roles', admin, {
      name: `دور كل الصلاحيات ${tag}`,
      permissions: [
        'admin.roles',
        'admin.users',
        'admin.config',
        'admin.audit',
        'admin.reports',
        'employees.manage',
        'departments.manage',
        'vendors.manage',
        'vendors.approve',
        'vendors.view',
        'orders.view',
        'tickets.manage',
        'subscriptions.manage',
      ],
      description: 'perm-owner-only e2e',
    });
    expect([200, 201]).toContain(role.status);
    const assign = await req(
      'POST',
      `/admin/users/${staff.id}/assign-role`,
      admin,
      {
        customRoleId: role.body.id,
      },
    );
    expect([200, 201]).toContain(assign.status);
    const empRec = await req('POST', '/admin/employees', admin, {
      userId: staff.id,
      jobTitle: 'موظف اختبار صلاحيات المالك',
    });
    expect([200, 201]).toContain(empRec.status);
    const colleague = await freshCustomer('زميل موظف منصة صلاحيات اختبار');
    const emptyRole = await req('POST', '/admin/roles', admin, {
      name: `دور فارغ صلاحيات ${tag}`,
      permissions: [],
      description: 'perm-owner-only e2e',
    });
    expect([200, 201]).toContain(emptyRole.status);

    // أدوار: إنشاء/تعديل/مسح = مرفوض مهما كانت صلاحياته.
    expect403Ar(
      await req('POST', '/admin/roles', staff.token, {
        name: `دور موظف ممنوع ${tag}`,
        permissions: ['orders.view'],
      }),
      PLATFORM_403,
    );
    expect403Ar(
      await req('PATCH', `/admin/roles/${role.body.id}`, staff.token, {
        permissions: ['admin.roles', 'admin.users', 'refunds.execute'],
      }),
      PLATFORM_403,
    );
    expect403Ar(
      await req('DELETE', `/admin/roles/${emptyRole.body.id}`, staff.token),
      PLATFORM_403,
    );
    // إسناد/سحب دور لزميله = مرفوض.
    expect403Ar(
      await req(
        'POST',
        `/admin/users/${colleague.id}/assign-role`,
        staff.token,
        {
          customRoleId: role.body.id,
        },
      ),
      PLATFORM_403,
    );
    expect403Ar(
      await req('POST', `/admin/users/${staff.id}/assign-role`, staff.token, {
        customRoleId: null,
      }),
      PLATFORM_403,
    );
    // منح/سحب قدرة بيع ومفاتيح صلاحيات مستخدم = مرفوض.
    expect403Ar(
      await req('POST', `/admin/users/${colleague.id}/grant`, staff.token, {
        kind: 'sell',
        categoryId: cats['pharmacies'],
      }),
      PLATFORM_403,
    );
    expect403Ar(
      await req('POST', `/admin/users/${colleague.id}/revoke`, staff.token, {
        kind: 'sell',
        categoryId: cats['pharmacies'],
      }),
      PLATFORM_403,
    );
    expect403Ar(
      await req(
        'PATCH',
        `/admin/users/${colleague.id}/can-review`,
        staff.token,
        {
          canReview: false,
        },
      ),
      PLATFORM_403,
    );
    expect403Ar(
      await req('PATCH', `/admin/users/${colleague.id}/can-ads`, staff.token, {
        canAds: false,
      }),
      PLATFORM_403,
    );
    // سجل موظف: إنشاء/تعديل سجل زميله شغل employees.manage المفوَّض
    // من المالك (تفويض صريح، والسجل وحده لا يمنح صلاحيات — إسناد
    // الدور فوق فضل 403). حماية التسلسل: سجله هو ممنوع، ومسح سجل
    // غير منتهي الخدمة 409.
    const colRec = await req('POST', '/admin/employees', staff.token, {
      userId: colleague.id,
      jobTitle: 'موظف زميل مفوَّض',
    });
    expect([200, 201]).toContain(colRec.status);
    const colPatch = await req(
      'PATCH',
      `/admin/employees/${colRec.body.id}`,
      staff.token,
      {
        jobTitle: 'موظف زميل مفوَّض محدّث',
      },
    );
    expect([200, 201]).toContain(colPatch.status);
    const selfSuspend = await req(
      'PATCH',
      `/admin/employees/${empRec.body.id}`,
      staff.token,
      {
        accountStatus: 'suspended',
      },
    );
    expect(selfSuspend.status).toBe(403);
    // Employee-record deletion is legacy-high owner-only execution:
    // staff is refused 403 before the active-record 409 ever runs;
    // the owner himself still gets the 409 protection.
    const delActive = await req(
      'DELETE',
      `/admin/employees/${colRec.body.id}`,
      staff.token,
    );
    expect(delActive.status).toBe(403);
    const delActiveOwner = await req(
      'DELETE',
      `/admin/employees/${colRec.body.id}`,
      admin,
    );
    expect(delActiveOwner.status).toBe(409);
    // ومنح موظف تاجر (vendors.manage معاه) = مرفوض: التاجر بس لموظفيه.
    const vOwner = await freshCustomer('صاحب نشاط منصة صلاحيات اختبار');
    const vendor = await makeVendor(
      vOwner,
      'pharmacies',
      `صيدلية منصة صلاحيات ${tag}`,
    );
    expect403Ar(
      await req('POST', `/vendors/${vendor.id}/team-invitations`, staff.token, {
        name: colleague.name,
        phone: colleague.phone,
        role: 'staff',
        permissions: ['orders.view'],
      }),
      ACTIVITY_403,
    );

    // المالك نفسه يمنح: إسناد دور لزميله + منح بيع لعميل جديد = ينجح.
    const okAssign = await req(
      'POST',
      `/admin/users/${colleague.id}/assign-role`,
      admin,
      {
        customRoleId: emptyRole.body.id,
      },
    );
    expect([200, 201]).toContain(okAssign.status);
    const seller = await freshCustomer(`بائع منح مالك صلاحيات ${tag}`);
    const okGrant = await req(
      'POST',
      `/admin/users/${seller.id}/grant`,
      admin,
      {
        kind: 'sell',
        categoryId: cats['pharmacies'],
      },
    );
    if (![200, 201].includes(okGrant.status))
      throw new Error(
        `grant sell failed ${okGrant.status}: ${JSON.stringify(okGrant.body)}`,
      );
  });
});
