// R1 F3 platform-scope fixes: D201/D303 (vendor-team payments.view
// finance scope), D304 (past fee effectiveDate), D202 (single merged
// classifieds activity), D401 (coupons.manage grantable + works).
// Runs against a live local API (fresh DB, SEED=true) like the other
// e2e suites; passwords from env only.
import { lettersOnlyName } from './letters-name';
interface ApiBody {
  byVendor: ApiBodyByVendor;
  categoryId: string;
  code: unknown;
  id: string;
  lines: unknown;
  message: unknown;
  pendingTerms: ApiBodyPendingTerms;
  scope: string;
  status: string;
  token: string;
  totals: ApiBodyTotals;
  vendorId: string;
  vendors: ApiBodyVendors;
  [key: string]: unknown;
}
interface Emp {
  fullName: unknown;
  id: string;
  phone: string;
  token: string;
}
interface ApiBodyItem {
  categoryId: string;
  id: string;
  nameAr: string;
  slug: string;
  status: string;
  vendorId: string;
}
type ApiBodyByVendor = ApiBodyByVendorItem[];
interface ApiBodyPendingTerms {
  amountMonthly: unknown;
}
interface ApiBodyTotals {
  subscription: number;
}
type ApiBodyVendors = ApiBodyVendorsItem[];
interface ApiBodyByVendorItem {
  id: unknown;
}
interface ApiBodyVendorsItem {
  vendorId: string;
}
function asArray(value: ApiBody): ApiBodyItem[];
function asArray<Item>(value: Item[]): Item[];
function asArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('expected an array response');
  return value as unknown[];
}

const BASE = process.env.API_BASE || 'http://localhost:3000';
const TAG = `R1F3-${Date.now()}`;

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
  let body: ApiBody = {} as ApiBody;
  try {
    body = JSON.parse(text) as ApiBody;
  } catch {
    body = {} as ApiBody;
  }
  return { status: res.status, body, text };
}
const get = (path: string, token?: string) => req('GET', path, token);

async function login(phone: string, password: string): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password,
  });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token;
}
async function ownerToken(): Promise<string> {
  const pw = process.env.OWNER_PASSWORD;
  if (!pw) throw new Error('OWNER_PASSWORD env var is required');
  return login('01000000000', pw);
}

let seq = 0;
async function freshUser(label: string) {
  seq += 1;
  const phone = `011${String(Date.now()).slice(-7)}${seq % 10}`;
  const fullName = lettersOnlyName(`${label} ${TAG} user name`);
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName,
  });
  expect(status).toBe(201);
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  expect([200, 201]).toContain(v.status);
  return {
    id: body.id,
    phone,
    fullName,
    token: v.body.token,
  };
}

async function catBySlug(slug: string) {
  const cats = await get('/categories');
  expect(cats.status).toBe(200);
  const cat = asArray(cats.body).find((c) => c.slug === slug)!;
  expect(cat).toBeTruthy();
  return cat;
}

async function ownerVendor(
  admin: string,
  ownerId: string,
  categoryId: string,
  nameAr: string,
) {
  const r = await req('POST', '/vendors/owner', admin, {
    ownerId,
    categoryId,
    nameAr,
    area: 'ديرب نجم',
    lat: 30.75,
    lng: 31.45,
    amountMonthly: 0,
    commissionPercent: 0,
    revenueModel: 'both',
  });
  expect([200, 201]).toContain(r.status);
  return r.body;
}

async function inviteAccept(
  vendorOwnerToken: string,
  vendorId: string,
  emp: Emp,
  permissions: string[],
) {
  const inv = await req(
    'POST',
    `/vendors/${vendorId}/team-invitations`,
    vendorOwnerToken,
    {
      name: emp.fullName,
      phone: emp.phone,
      role: 'cashier',
      permissions,
    },
  );
  expect([200, 201]).toContain(inv.status);
  const mine = await get('/team-invitations/mine', emp.token);
  const row = asArray(mine.body).find(
    (i) => i.vendorId === vendorId && i.status === 'pending',
  )!;
  expect(row).toBeTruthy();
  const acc = await req(
    'POST',
    `/team-invitations/${row.id}/accept`,
    emp.token,
    {},
  );
  expect([200, 201]).toContain(acc.status);
}

describe('R1 F3 platform scope', () => {
  it('D201/D303: payments.view employee sees authorized vendor finance only (report/CSV/vendor-account/ledger)', async () => {
    const admin = await ownerToken();
    const shops = await catBySlug('shops');
    const ownerA = await freshUser('ownerA');
    const ownerB = await freshUser('ownerB');
    const emp = await freshUser('empPay');
    const vA = await ownerVendor(admin, ownerA.id, shops.id, `${TAG} نشاط أ`);
    const vB = await ownerVendor(admin, ownerB.id, shops.id, `${TAG} نشاط ب`);
    // Employee at BOTH vendors; payments.view only at A.
    await inviteAccept(ownerA.token, vA.id, emp, ['payments.view']);
    await inviteAccept(ownerB.token, vB.id, emp, ['orders.view']);

    // Real money on A: subscription 300 marked cash-paid by owner.
    const terms = await req('PATCH', `/vendors/${vA.id}/terms`, admin, {
      amountMonthly: 300,
      commissionPercent: 0,
      revenueModel: 'subscription',
    });
    expect(terms.status).toBe(200);
    const subA = await get(`/subscriptions/vendor/${vA.id}`, admin);
    const paidMark = await req(
      'POST',
      `/subscriptions/${subA.body.id}/mark-cash-paid`,
      admin,
      { months: 1 },
    );
    expect([200, 201]).toContain(paidMark.status);

    const rep = await get('/finance/report', emp.token);
    expect(rep.status).toBe(200);
    expect(rep.body.scope).toBe('vendor');
    const byVendorIds = rep.body.byVendor.map((r) => r.id);
    expect(byVendorIds).toContain(vA.id);
    expect(byVendorIds).not.toContain(vB.id);
    expect(JSON.stringify(rep.body.lines)).not.toContain(vB.id);
    // The vendor's actual figures, identical to the vendor owner's.
    const repOwner = await get('/finance/report', ownerA.token);
    expect(rep.body.totals.subscription).toBe(300);
    expect(rep.body.totals).toEqual(repOwner.body.totals);

    // Safe scope selection: A ok, B forbidden (IDOR).
    const repA = await get(
      `/finance/report?personType=vendor&personId=${vA.id}`,
      emp.token,
    );
    expect(repA.status).toBe(200);
    expect(repA.body.scope).toBe('vendor');
    const repB = await get(
      `/finance/report?personType=vendor&personId=${vB.id}`,
      emp.token,
    );
    expect(repB.status).toBe(403);

    const vaA = await get(
      `/finance/vendor-account?vendorId=${vA.id}`,
      emp.token,
    );
    expect(vaA.status).toBe(200);
    expect(vaA.body.vendors.map((v) => v.vendorId)).toEqual([vA.id]);
    const vaB = await get(
      `/finance/vendor-account?vendorId=${vB.id}`,
      emp.token,
    );
    expect(vaB.status).toBe(403);
    const vaAll = await get('/finance/vendor-account', emp.token);
    expect(vaAll.body.vendors.map((v) => v.vendorId)).toEqual([vA.id]);

    // ADM-016: تصدير مال النشاط منفصل عن payments.view — موظف
    // الفريق يرى ولا يصدّر (403)، وصاحب النشاط يصدّر نشاطه بس.
    const csv = await get('/finance/export/report.csv', emp.token);
    expect(csv.status).toBe(403);
    const csvOwner = await get('/finance/export/report.csv', ownerA.token);
    expect(csvOwner.status).toBe(200);
    expect(csvOwner.text).toContain(`${TAG} نشاط أ`);
    expect(csvOwner.text).not.toContain(`${TAG} نشاط ب`);
    const csvB = await get(
      `/finance/export/report.csv?personType=vendor&personId=${vB.id}`,
      emp.token,
    );
    expect(csvB.status).toBe(403);

    const ledger = await get('/finance/ledger', emp.token);
    expect(ledger.status).toBe(200);
    expect(JSON.stringify(ledger.body)).not.toContain(vB.id);

    // No-permission stranger: no vendor figures at all.
    const stranger = await freshUser('stranger');
    const repS = await get('/finance/report', stranger.token);
    expect(repS.body.scope).toBe('customer');
    expect(JSON.stringify(repS.body.byVendor)).not.toContain(vA.id);
    const vaS = await get(
      `/finance/vendor-account?vendorId=${vA.id}`,
      stranger.token,
    );
    expect(vaS.status).toBe(403);
  });

  it('D304: past fee effectiveDate rejected in Arabic, pending terms untouched; today/future work', async () => {
    const admin = await ownerToken();
    const shops = await catBySlug('shops');
    const owner = await freshUser('feeOwner');
    const v = await ownerVendor(admin, owner.id, shops.id, `${TAG} رسوم`);
    const future = new Date(Date.now() + 30 * 86400000)
      .toISOString()
      .slice(0, 10);
    const ok = await req(
      'POST',
      `/subscriptions/vendor/${v.id}/change-fees`,
      admin,
      {
        amountMonthly: 200,
        commissionPercent: 0,
        revenueModel: 'subscription',
        effectiveDate: future,
      },
    );
    expect([200, 201]).toContain(ok.status);
    const past = await req(
      'POST',
      `/subscriptions/vendor/${v.id}/change-fees`,
      admin,
      {
        amountMonthly: 999,
        commissionPercent: 0,
        revenueModel: 'subscription',
        effectiveDate: '2020-01-01',
      },
    );
    expect(past.status).toBe(400);
    expect(String(past.body.message)).toContain('الماضي');
    // Pending terms still the future 200 ones; vendor not paused by the reject.
    // Assert on the pendingTerms fields themselves, NOT on the whole JSON
    // body: a substring scan for '999' false-positives on any id/timestamp
    // that happens to contain those digits (CI flake, run 48768892555).
    const act = await get(`/subscriptions/vendor/${v.id}/activation`, admin);
    expect(act.status).toBe(200);
    expect(act.body.pendingTerms).toMatchObject({
      amountMonthly: 200,
      commissionPercent: 0,
      revenueModel: 'subscription',
      effectiveDate: future,
    });
    expect(act.body.pendingTerms.amountMonthly).not.toBe(999);
    // Today is allowed (existing behaviour: due immediately).
    const today = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Cairo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());
    const v2owner = await freshUser('feeOwner2');
    const v2 = await ownerVendor(
      admin,
      v2owner.id,
      shops.id,
      `${TAG} رسوم اليوم`,
    );
    const todayRes = await req(
      'POST',
      `/subscriptions/vendor/${v2.id}/change-fees`,
      admin,
      {
        amountMonthly: 0,
        commissionPercent: 5,
        revenueModel: 'commission',
        effectiveDate: today,
      },
    );
    expect([200, 201]).toContain(todayRes.status);
  });

  it('D202: no second classifieds activity (create/owner-create/approve/move); resident listing still works', async () => {
    const admin = await ownerToken();
    const cls = await catBySlug('classifieds');
    const shops = await catBySlug('shops');
    const resident = await freshUser('resident');
    // Join request for a separate classifieds activity: rejected, guided to listings.
    const join = await req('POST', '/vendors', resident.token, {
      nameAr: `${TAG} سوق منفصل`,
      categoryId: cls.id,
      area: 'ديرب نجم',
      lat: 30.75,
      lng: 31.45,
    });
    expect(join.status).toBe(409);
    expect(String(join.body.message)).toContain('الإعلانات المبوبة');
    // Owner-create approved classifieds activity: rejected too.
    const oc = await req('POST', '/vendors/owner', admin, {
      ownerId: resident.id,
      categoryId: cls.id,
      nameAr: `${TAG} مبوبة ثانية`,
      area: 'ديرب نجم',
      lat: 30.75,
      lng: 31.45,
    });
    expect(oc.status).toBe(409);
    // Pending shops vendor cannot be approved INTO classifieds.
    const join2 = await req('POST', '/vendors', resident.token, {
      nameAr: `${TAG} محل للتحويل`,
      categoryId: shops.id,
      area: 'ديرب نجم',
      lat: 30.75,
      lng: 31.45,
    });
    expect([200, 201]).toContain(join2.status);
    const approveInto = await req(
      'POST',
      `/vendors/${join2.body.id}/approve`,
      admin,
      {
        categoryId: cls.id,
        amountMonthly: 0,
        commissionPercent: 0,
        revenueModel: 'both',
      },
    );
    expect(approveInto.status).toBe(409);
    const still = await get(`/vendors/${join2.body.id}`, admin);
    expect(still.body.status).toBe('pending');
    expect(still.body.categoryId).toBe(shops.id);
    // Exactly one approved classifieds activity, the merged one.
    const list = await get(
      `/vendors?categoryId=${cls.id}&status=approved`,
      admin,
    );
    const approvedCls = asArray(list.body).filter(
      (x) => x.categoryId === cls.id,
    );
    expect(asArray(approvedCls).length).toBe(1);
    expect(asArray(approvedCls)[0].nameAr).toBe('الإعلانات المبوبة');
    // Resident advertiser path intact: listing under merged activity.
    const pkgs = await get('/ads/packages', resident.token).catch(() => null);
    void pkgs;
    const ad = await req('POST', '/ads', resident.token, {
      kind: 'listing',
      package: 'weekly',
      titleAr: `${TAG} إعلان أهالي`,
      price: 200,
      paidAmount: 200,
      receiptNumber: `${TAG}-rcpt`,
      paymentMethod: 'instapay',
      targetSectionId: cls.id,
      adType: 'بيع',
      itemPrice: 3000,
    });
    expect([200, 201]).toContain(ad.status);
    expect(ad.body.vendorId).toBe(asArray(approvedCls)[0].id);
    if (ad.body.id) await req('DELETE', `/ads/${ad.body.id}`, admin);
  });

  it('D401: coupons.manage grantable to custom platform role and actually works; * still not grantable', async () => {
    const admin = await ownerToken();
    const staff = await freshUser('couponStaff');
    const role = await req('POST', '/admin/roles', admin, {
      name: `role-${TAG}`,
      permissions: ['coupons.manage'],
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
    const code = `R1F3${String(Date.now()).slice(-6)}`;
    const created = await req('POST', '/coupons', staff.token, {
      code,
      type: 'pct',
      value: 5,
      description: TAG,
    });
    expect([200, 201]).toContain(created.status);
    const listAdmin = await get('/coupons/admin', staff.token);
    expect(listAdmin.status).toBe(200);
    expect(JSON.stringify(listAdmin.body)).toContain(code);
    if (created.body.id) {
      const del = await req(
        'DELETE',
        `/coupons/${created.body.id}`,
        staff.token,
      );
      expect([200, 201]).toContain(del.status);
    }
    // No permission: forbidden. Wildcard: never grantable.
    const plain = await freshUser('plainCoupon');
    const denied = await get('/coupons/admin', plain.token);
    expect(denied.status).toBe(403);
    const wild = await req('POST', '/admin/roles', admin, {
      name: `role-wild-${TAG}`,
      permissions: ['*'],
    });
    expect(wild.status).toBe(400);
    // coupons.manage بقت قابلة للمنح لموظف النشاط (أحمد 2026-12-15:
    // أي صلاحية لموظفيه مقيدة بنشاطه) — الدعوة تنجح، وأكواد المنصة
    // (admin.*) تفضل محجوبة عن الفريق 400.
    const shops = await catBySlug('shops');
    const vOwner = await freshUser('teamCouponOwner');
    const v = await ownerVendor(
      admin,
      vOwner.id,
      shops.id,
      `${TAG} فريق كوبون`,
    );
    const inv = await req(
      'POST',
      `/vendors/${v.id}/team-invitations`,
      vOwner.token,
      {
        name: plain.fullName,
        phone: plain.phone,
        role: 'cashier',
        permissions: ['coupons.manage'],
      },
    );
    expect([200, 201]).toContain(inv.status);
    const plain2 = await freshUser('plainCoupon2');
    const invBad = await req(
      'POST',
      `/vendors/${v.id}/team-invitations`,
      vOwner.token,
      {
        name: plain2.fullName,
        phone: plain2.phone,
        role: 'cashier',
        permissions: ['admin.config'],
      },
    );
    expect(invBad.status).toBe(400);
    if (role.body.id)
      await req('DELETE', `/admin/roles/${role.body.id}`, admin);
  });
});
