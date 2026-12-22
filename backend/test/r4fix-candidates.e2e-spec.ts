// R4 fix candidates (round 4, parallel fix branch) — real HTTP
// against $API_BASE with a seeded DB, like the other e2e specs.
// D501: change-fees with no component / same values is an Arabic
// 400 with NO pendingTerms and NO vendor notification; one
// component and explicit 0 keep working (R3-D202 contract).
// D502: NotFound / revenueModel / suspended-vendor rejections are
// Arabic, status codes unchanged.
// D101 (inside D502 scope): the five ad-create rejections and
// out-of-stock are Arabic.
import { lettersOnlyName } from './letters-name';
interface ApiBody {
  activationState: string;
  code: unknown;
  id: string;
  message: string;
  packages: ApiBodyPackages;
  pendingTerms: ApiBodyPendingTerms;
  token: string;
  [key: string]: unknown;
}
interface ApiBodyItem {
  data: ApiBodyItemData;
  id: string;
  slug: string;
  type: string;
}
type ApiBodyPackages = ApiBodyPackagesItem[];
interface ApiBodyPendingTerms {
  amountMonthly: number;
  commissionPercent: number;
}
interface ApiBodyItemData {
  vendorId: string;
}
interface ApiBodyPackagesItem {
  price: number;
}
function asArray(value: ApiBody): ApiBodyItem[];
function asArray<Item>(value: Item[]): Item[];
function asArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('expected an array response');
  return value as unknown[];
}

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
  const text = await res.text();
  let body: ApiBody = {} as ApiBody;
  try {
    body = JSON.parse(text) as ApiBody;
  } catch {
    body = {} as ApiBody;
  }
  return { status: res.status, body, text };
}

let seq = 0;
const uniqPhone = () => `011${String(Date.now()).slice(-7)}${seq++ % 10}`;
const cairoToday = () =>
  new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' });
const addDays = (d: string, n: number) => {
  const dt = new Date(`${d}T12:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + n);
  return dt.toISOString().slice(0, 10);
};

async function freshUser(name: string) {
  name = lettersOnlyName(name); // R61 letters-only fixture name
  const phone = uniqPhone();
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: `${name} اختبار جولة رابعة`,
  });
  expect(status).toBe(201);
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  expect([200, 201]).toContain(v.status);
  return { id: body.id, token: v.body.token, phone };
}

async function ownerToken(): Promise<string> {
  const pw = process.env.OWNER_PASSWORD;
  if (!pw) throw new Error('OWNER_PASSWORD env var is required');
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone: '01000000000',
    password: pw,
  });
  expect([200, 201]).toContain(status);
  return body.token;
}

async function login(phone: string): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password: 'TestPass2026!',
  });
  expect([200, 201]).toContain(status);
  return body.token;
}

async function catId(slug: string): Promise<string> {
  const cats = await req('GET', '/categories');
  const cat = asArray(cats.body).find((c) => c.slug === slug)!;
  expect(cat).toBeTruthy();
  return cat.id;
}

async function makeVendor(
  admin: string,
  slug: string,
  terms: Record<string, unknown>,
) {
  const categoryId = await catId(slug);
  const owner = await freshUser('R4FIX مالك نشاط');
  const v = await req('POST', '/vendors', owner.token, {
    nameAr: `R4FIX نشاط ${uniqPhone()}`,
    categoryId,
    city: 'ديرب نجم',
    area: 'وسط البلد',
    lat: 30.751545,
    lng: 31.457491,
  });
  expect([200, 201]).toContain(v.status);
  const vendorId = v.body.id;
  const ap = await req('POST', `/vendors/${vendorId}/approve`, admin, {
    ownerId: owner.id,
    categoryId,
    ...terms,
  });
  expect([200, 201]).toContain(ap.status);
  const token = await login(owner.phone);
  const agree = await req(
    'POST',
    `/subscriptions/vendor/${vendorId}/agree-terms`,
    token,
    {},
  );
  expect([200, 201, 409]).toContain(agree.status);
  const amount = Number(terms.amountMonthly ?? 0);
  if (amount > 0) {
    const r = await req(
      'POST',
      `/subscriptions/vendor/${vendorId}/submit-receipt`,
      token,
      {
        method: 'cash',
        amount,
      },
    );
    expect([200, 201]).toContain(r.status);
    const c = await req(
      'POST',
      `/subscriptions/receipts/${r.body.id}/confirm`,
      admin,
      { reason: 'تحقق' },
    );
    expect([200, 201]).toContain(c.status);
  }
  const pd = await req('PATCH', `/vendors/${vendorId}/payment-details`, token, {
    paymentDetails: { instapay: 'r4fix@instapay', instapayName: 'تاجر اختبار' },
    enabledPaymentMethods: ['instapay', 'cash_on_delivery'],
  });
  expect([200, 201]).toContain(pd.status);
  return { vendorId, ownerToken: token, catId: categoryId };
}

async function feeChangeBells(
  token: string,
  vendorId: string,
): Promise<number> {
  const d = await req('GET', '/notifications?limit=100', token);
  expect(d.status).toBe(200);
  const list = Array.isArray(d.body) ? asArray(d.body) : [];
  return list.filter(
    (n) => n.type === 'vendor_fee_change' && n.data?.vendorId === vendorId,
  ).length;
}

describe('R4 fix candidates D501/D502/D101', () => {
  it('D501: change-fees بلا مكوّن أو بنفس القيم = 400 عربي بلا pending ولا إشعار', async () => {
    const admin = await ownerToken();
    const vendor = await makeVendor(admin, 'restaurants', {
      revenueModel: 'both',
      amountMonthly: 400,
      commissionPercent: 10,
    });
    const eff = addDays(cairoToday(), 10);
    const bellsBefore = await feeChangeBells(
      vendor.ownerToken,
      vendor.vendorId,
    );

    // Both fields empty: the frontend used to send {effectiveDate}.
    const empty = await req(
      'POST',
      `/subscriptions/vendor/${vendor.vendorId}/change-fees`,
      admin,
      {
        effectiveDate: cairoToday(),
      },
    );
    expect(empty.status).toBe(400);
    expect(String(empty.body?.message ?? '')).toContain('مفيش تغيير في الرسوم');

    // Same values as effective (both, and one component alone).
    for (const payload of [
      { amountMonthly: 400, commissionPercent: 10, effectiveDate: eff },
      { commissionPercent: 10, effectiveDate: eff },
      { amountMonthly: 400, effectiveDate: eff },
    ]) {
      const r = await req(
        'POST',
        `/subscriptions/vendor/${vendor.vendorId}/change-fees`,
        admin,
        payload,
      );
      expect(r.status).toBe(400);
      expect(String(r.body?.message ?? '')).toContain('مفيش تغيير في الرسوم');
    }

    // Every empty shape (money-team confirmation): both null and
    // both "" — "" used to zero the fees silently into 0/0 pending.
    for (const payload of [
      { amountMonthly: null, commissionPercent: null, effectiveDate: eff },
      { amountMonthly: '', commissionPercent: '', effectiveDate: eff },
      { amountMonthly: '', commissionPercent: 10, effectiveDate: eff },
    ]) {
      const r = await req(
        'POST',
        `/subscriptions/vendor/${vendor.vendorId}/change-fees`,
        admin,
        payload,
      );
      expect(r.status).toBe(400);
      // null/"" shapes are refused at DTO numeric validation before the
      // service noop guard; either Arabic 400 is the contract, and the
      // no-pending/no-bell assertions below pin the no-effect part.
      expect(String(r.body?.message ?? '')).toMatch(
        /مفيش تغيير في الرسوم|يجب أن يكون رقمًا/,
      );
    }

    const act = await req(
      'GET',
      `/subscriptions/vendor/${vendor.vendorId}/activation`,
      admin,
    );
    expect(act.body.pendingTerms ?? null).toBeNull();
    expect(act.body.activationState).toBe('active');
    expect(await feeChangeBells(vendor.ownerToken, vendor.vendorId)).toBe(
      bellsBefore,
    );

    // One real component still works; re-sending it is a no-op that
    // preserves the pending terms (no agreedAt reset, no new bell).
    const ch = await req(
      'POST',
      `/subscriptions/vendor/${vendor.vendorId}/change-fees`,
      admin,
      {
        commissionPercent: 20,
        effectiveDate: eff,
      },
    );
    expect([200, 201]).toContain(ch.status);
    expect(ch.body.pendingTerms.amountMonthly).toBe(400);
    expect(ch.body.pendingTerms.commissionPercent).toBe(20);
    const bellsAfterChange = await feeChangeBells(
      vendor.ownerToken,
      vendor.vendorId,
    );
    expect(bellsAfterChange).toBe(bellsBefore + 1);

    const again = await req(
      'POST',
      `/subscriptions/vendor/${vendor.vendorId}/change-fees`,
      admin,
      {
        commissionPercent: 20,
        effectiveDate: eff,
      },
    );
    expect(again.status).toBe(400);
    const act2 = await req(
      'GET',
      `/subscriptions/vendor/${vendor.vendorId}/activation`,
      admin,
    );
    expect(act2.body.pendingTerms.amountMonthly).toBe(400);
    expect(act2.body.pendingTerms.commissionPercent).toBe(20);
    expect(await feeChangeBells(vendor.ownerToken, vendor.vendorId)).toBe(
      bellsAfterChange,
    );

    // Explicit 0 zeroes a non-zero component (contract preserved).
    const zero = await req(
      'POST',
      `/subscriptions/vendor/${vendor.vendorId}/change-fees`,
      admin,
      {
        commissionPercent: 0,
        effectiveDate: eff,
      },
    );
    expect([200, 201]).toContain(zero.status);
    expect(zero.body.pendingTerms.commissionPercent).toBe(0);

    // Review note (D501 family): pending terms under a DIFFERENT
    // model than the effective one + date-only (no revenueModel)
    // must not replace the pending terms or notify — the merge
    // under the effective model used to differ and pass.
    const subOnly = await makeVendor(admin, 'restaurants', {
      revenueModel: 'subscription',
      amountMonthly: 400,
    });
    const modelSwitch = await req(
      'POST',
      `/subscriptions/vendor/${subOnly.vendorId}/change-fees`,
      admin,
      {
        revenueModel: 'commission',
        commissionPercent: 15,
        effectiveDate: eff,
      },
    );
    expect([200, 201]).toContain(modelSwitch.status);
    expect(modelSwitch.body.pendingTerms.commissionPercent).toBe(15);
    const bellsAfterSwitch = await feeChangeBells(
      subOnly.ownerToken,
      subOnly.vendorId,
    );
    for (const payload of [
      { effectiveDate: eff },
      { amountMonthly: null, commissionPercent: null, effectiveDate: eff },
      { amountMonthly: 0, commissionPercent: 15, effectiveDate: eff },
    ]) {
      const r = await req(
        'POST',
        `/subscriptions/vendor/${subOnly.vendorId}/change-fees`,
        admin,
        payload,
      );
      expect(r.status).toBe(400);
      expect(String(r.body?.message ?? '')).toContain('مفيش تغيير في الرسوم');
    }
    const act3 = await req(
      'GET',
      `/subscriptions/vendor/${subOnly.vendorId}/activation`,
      admin,
    );
    expect(act3.body.pendingTerms.commissionPercent).toBe(15);
    expect(act3.body.pendingTerms.amountMonthly).toBe(0);
    expect(await feeChangeBells(subOnly.ownerToken, subOnly.vendorId)).toBe(
      bellsAfterSwitch,
    );
  }, 120000);

  it('D502: NotFound وrevenueModel والموقوف بالعربي وأكواد الحالة كما هي', async () => {
    const admin = await ownerToken();
    const missing = '00000000-0000-4000-8000-000000000001';
    const nf = await req(
      'POST',
      `/subscriptions/vendor/${missing}/change-fees`,
      admin,
      {
        commissionPercent: 5,
        effectiveDate: addDays(cairoToday(), 5),
      },
    );
    expect(nf.status).toBe(404);
    expect(String(nf.body?.message ?? '')).toBe('النشاط غير موجود');

    const vendor = await makeVendor(admin, 'restaurants', {
      revenueModel: 'both',
      amountMonthly: 300,
      commissionPercent: 10,
    });
    const badModel = await req(
      'POST',
      `/subscriptions/vendor/${vendor.vendorId}/change-fees`,
      admin,
      {
        commissionPercent: 12,
        revenueModel: 'bogus',
        effectiveDate: addDays(cairoToday(), 5),
      },
    );
    expect(badModel.status).toBe(400);
    expect(String(badModel.body?.message ?? '')).toContain(
      'نموذج الإيراد لازم يكون',
    );

    const customer = await freshUser('R4FIX عميل');
    const badOrder = await req('POST', '/orders', customer.token, {
      vendorId: missing,
      items: [{ productId: missing, quantity: 1 }],
      deliveryType: 'pickup',
      paymentMethod: 'cash_on_delivery',
      place: 'ديرب نجم',
    });
    expect(badOrder.status).toBe(404);
    expect(String(badOrder.body?.message ?? '')).toBe('النشاط غير موجود');

    const susp = await req(
      'PATCH',
      `/vendors/${vendor.vendorId}/status`,
      admin,
      { status: 'suspended' },
    );
    expect(susp.status).toBe(200);
    const blocked = await req(
      'POST',
      `/vendors/${vendor.vendorId}/products`,
      vendor.ownerToken,
      {
        nameAr: `R4FIX منتج موقوف ${uniqPhone()}`,
        description: 'وصف منتج اختبار',
        categoryId: vendor.catId,
        price: 11,
        stock: 5,
      },
    );
    expect(blocked.status).toBe(400);
    expect(String(blocked.body?.message ?? '')).toContain('النشاط موقوف مؤقتًا');
  }, 120000);

  it('D101: رفض إنشاء الإعلان الخمسة ونفاد المخزون بالعربي', async () => {
    const admin = await ownerToken();
    const customer = await freshUser('R4FIX معلن');
    const pkgs = await req('GET', '/ads/packages');
    const serverPrice = Number(pkgs.body?.packages?.[0]?.price ?? 200);
    const base = {
      package: 'monthly',
      titleAr: `R4FIX إعلان ${uniqPhone()}`,
      kind: 'listing',
      itemPrice: 1000,
      price: serverPrice,
      paidAmount: serverPrice,
      receiptNumber: `R4FIX-${uniqPhone()}`,
      paymentMethod: 'cash',
    };
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ ...base, itemPrice: -5 }, 'يجب أن يكون 0 أو أكثر'], // negative-price rule fires before the missing-price message
      [{ ...base, itemPrice: undefined }, 'سعر بيع السلعة إجباري'],
      [{ ...base, price: serverPrice + 1 }, 'سعر الإعلان لازم يكون سعر الباقة'],
      [
        { ...base, paidAmount: serverPrice + 1 },
        'المبلغ المدفوع لازم يساوي سعر الباقة',
      ],
      [
        { ...base, receiptNumber: undefined, paymentMethod: undefined },
        'الإعلان المدفوع محتاج رقم إيصال وطريقة دفع',
      ],
    ];
    for (const [payload, ar] of cases) {
      const r = await req('POST', '/ads', customer.token, payload);
      expect(r.status).toBe(400);
      expect(String(r.body?.message ?? '')).toContain(ar);
    }

    const vendor = await makeVendor(admin, 'restaurants', {
      revenueModel: 'both',
      amountMonthly: 300,
      commissionPercent: 10,
    });
    const p = await req(
      'POST',
      `/vendors/${vendor.vendorId}/products`,
      vendor.ownerToken,
      {
        nameAr: `R4FIX منتج محدود ${uniqPhone()}`,
        description: 'وصف منتج اختبار',
        categoryId: vendor.catId,
        price: 50,
        stock: 3,
      },
    );
    expect([200, 201]).toContain(p.status);
    const o = await req('POST', '/orders', customer.token, {
      vendorId: vendor.vendorId,
      items: [{ productId: p.body.id, quantity: 4 }],
      deliveryType: 'pickup',
      paymentMethod: 'cash_on_delivery',
      place: 'ديرب نجم',
    });
    expect(o.status).toBe(400);
    expect(String(o.body?.message ?? '')).toContain('المخزون مش كافي');
  }, 120000);
});
