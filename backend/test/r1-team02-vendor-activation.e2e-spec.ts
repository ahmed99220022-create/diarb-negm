// R1-T02 (2026-12-11) — اعتماد مرفوض الشروط لازم يسيب الطلب pending:
// مبلغ/عمولة سالبة أو باقة غير موجودة كانت بتقلب النشاط approved
// ومفعّل بصلاحيات كاملة بلا شروط رغم رجوع خطأ للمالك (تجاوز كل
// نماذج الإيراد). وكمان التجربة/تغيير الرسوم لنشاط pending/مرفوض.
const BASE = process.env.API_BASE || 'http://localhost:3000';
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
  return {
    status: res.status,
    body: (await res.json().catch(() => ({}))) as any,
  };
}
let seq = 0;
const uniq = (b: string) => `${b} R1T02 ${Date.now()}-${seq++}`;
async function freshUser() {
  const phone = `011${String(Date.now()).slice(-7)}${seq++ % 10}`;
  const r = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'PFIRST test user عام',
  });
  expect(r.status).toBe(201);
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: r.body.code,
  });
  return { id: r.body.id as string, phone, token: v.body.token as string };
}
describe('R1-T02 vendor activation — rejected approve leaves request pending', () => {
  let admin: string;
  let restCat: any;
  beforeAll(async () => {
    const r = await req('POST', '/auth/login', undefined, {
      phone: '01000000000',
      password: process.env.OWNER_PASSWORD,
    });
    expect([200, 201]).toContain(r.status);
    admin = r.body.token;
    const cats = await req('GET', '/categories');
    restCat = (cats.body as any[]).find((c) => c.slug === 'restaurants');
    expect(restCat).toBeTruthy();
  });
  async function pendingVendor() {
    const owner = await freshUser();
    const r = await req('POST', '/vendors', owner.token, {
      nameAr: uniq('مطعم اعتماد'),
      categoryId: restCat.id,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(r.status);
    expect(r.body.status).toBe('pending');
    return { owner, vendor: r.body };
  }
  async function statusOf(id: string) {
    const r = await req('GET', `/vendors/${id}`, admin);
    expect(r.status).toBe(200);
    return r.body.status;
  }
  it.each([
    ['amountMonthly=-500', { amountMonthly: -500, commissionPercent: 0 }],
    ['commissionPercent=-5', { amountMonthly: 0, commissionPercent: -5 }],
    ['commissionPercent=101', { amountMonthly: 0, commissionPercent: 101 }],
    ['bogus planId', { planId: '00000000-0000-4000-8000-000000000099' }],
    ['non-uuid planId', { planId: 'not-a-plan' }],
    [
      'non-uuid categoryId',
      { amountMonthly: 0, commissionPercent: 0, categoryId: 'not-a-cat' },
    ],
    [
      'non-uuid ownerId',
      { amountMonthly: 0, commissionPercent: 0, ownerId: 'not-a-user' },
    ],
  ])(
    'approve with %s is rejected and vendor stays pending',
    async (_n, terms: any) => {
      const { owner, vendor } = await pendingVendor();
      const r = await req('POST', `/vendors/${vendor.id}/approve`, admin, {
        ownerId: owner.id,
        categoryId: restCat.id,
        ...terms,
      });
      expect(r.status).toBeGreaterThanOrEqual(400);
      expect(await statusOf(vendor.id)).toBe('pending');
      // واعتماد صحيح بعدها يشتغل عادي (الطلب ما اتكسرش).
      const ok = await req('POST', `/vendors/${vendor.id}/approve`, admin, {
        ownerId: owner.id,
        categoryId: restCat.id,
        amountMonthly: 0,
        commissionPercent: 0,
      });
      expect([200, 201]).toContain(ok.status);
      expect(await statusOf(vendor.id)).toBe('approved');
    },
  );
  it('owner-create with negative amount creates nothing', async () => {
    const owner = await freshUser();
    const nameAr = uniq('مطعم إنشاء مالك');
    const r = await req('POST', '/vendors/owner', admin, {
      nameAr,
      ownerId: owner.id,
      categoryId: restCat.id,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
      amountMonthly: -500,
      commissionPercent: 0,
    });
    expect(r.status).toBeGreaterThanOrEqual(400);
    const list = await req('GET', `/vendors?ownerId=${owner.id}`, admin);
    const rows = Array.isArray(list.body)
      ? list.body
      : (list.body?.items ?? []);
    expect(rows.some((x: any) => x.nameAr === nameAr)).toBe(false);
  });
  it('grant-trial / change-fees on pending or rejected vendor are rejected', async () => {
    const { vendor } = await pendingVendor();
    const today = new Date().toLocaleDateString('en-CA', {
      timeZone: 'Africa/Cairo',
    });
    const trial = await req(
      'POST',
      `/subscriptions/vendor/${vendor.id}/grant-trial`,
      admin,
      { days: 7 },
    );
    expect(trial.status).toBeGreaterThanOrEqual(400);
    const fees = await req(
      'POST',
      `/subscriptions/vendor/${vendor.id}/change-fees`,
      admin,
      { amountMonthly: 300, effectiveDate: today },
    );
    expect(fees.status).toBeGreaterThanOrEqual(400);
    const rej = await req('PATCH', `/vendors/${vendor.id}/status`, admin, {
      status: 'rejected',
    });
    expect(rej.status).toBe(200);
    const trial2 = await req(
      'POST',
      `/subscriptions/vendor/${vendor.id}/grant-trial`,
      admin,
      { days: 7 },
    );
    expect(trial2.status).toBeGreaterThanOrEqual(400);
    const fees2 = await req(
      'POST',
      `/subscriptions/vendor/${vendor.id}/change-fees`,
      admin,
      { amountMonthly: 300, effectiveDate: today },
    );
    expect(fees2.status).toBeGreaterThanOrEqual(400);
    expect(await statusOf(vendor.id)).toBe('rejected');
  });
});
