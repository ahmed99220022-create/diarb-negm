// F32 VENDOR slice — vendor journey regression tests (real HTTP against
// the throwaway backend on $API_BASE, same harness as app.e2e-spec.ts).
//
// Covers the vendor slice end to end:
//  F32-V1  S4b privacy: registered account-holder NAMES never leak on
//          customer-facing vendor reads (GET /vendors/:id guest,
//          GET /vendors list, live-customer full read, payment-methods
//          read) — numbers yes, names never.
//  F32-V2  the vendor himself + the owner DO see the names.
//  F32-V3  name required with number: PATCH payment-details with a
//          number but no name -> 400 naming the method; with name -> 200.
//  F32-V4  vendor display title by profession + gender (never generic):
//          education male -> أستاذ, doctors female -> دكتورة,
//          restaurants male -> التاجر, restaurants female -> التاجرة,
//          unknown gender -> ownerTitle null (neutral fallback).
//  F32-V5  vendor report scoping: GET /finance/report shows only the
//          vendor's own lines; another vendor's personId -> 403;
//          personType=customer -> 403.
//  F32-V6  subscription view: GET /subscriptions/vendor/:id carries
//          subscriptionGraceDays (owner-set value, seed default 7);
//          owner sets 15 -> the vendor read shows 15 (reset to 7).
//  F32-V7  receipt notification to the vendor carries amount +
//          reference + Arabic method label + customer name + phone.
//  F32-V8  vendor onboarding: register -> approve -> first product
//          (same flow as fix-finish-onboarding, re-asserted here so
//          the slice owns its entry point).
//
// Per-test timeout is 60 s: each test builds whole journeys (several
// bcrypt + sequential HTTP calls) and the shared VM is slow.
import { lettersOnlyName } from './letters-name';
interface ApiBody {
  active: boolean;
  amount: number;
  bodyAr: string | number;
  code: unknown;
  commissionPercent: unknown;
  customerPhone: string;
  details: ApiBodyDetails;
  id: string;
  message: string;
  method: string;
  onlinePayableTotal: unknown;
  orderId: string;
  orderNumber: string;
  ownerTitle: string;
  paymentDetails: ApiBodyPaymentDetails;
  receiptNumber: unknown;
  slug: string;
  status: string;
  subscriptionAmount: unknown;
  subscriptionGraceDays: number;
  titleAr: string;
  token: string;
  [key: string]: unknown;
}
type ApiBodyDetails = ApiBodyDetailsItem[];
interface ApiBodyPaymentDetails {
  instapay: string;
  instapayName: string;
  walletNames: ApiBodyPaymentDetailsWalletNames;
  wallets: ApiBodyPaymentDetailsWallets;
}
interface ApiBodyDetailsItem {
  method: string;
  value: string;
}
interface ApiBodyPaymentDetailsWalletNames {
  vodafone: string;
}
interface ApiBodyPaymentDetailsWallets {
  vodafone: string;
}
function asArray(value: ApiBody): ApiBody[];
function asArray<Item>(value: Item[]): Item[];
function asArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('expected an array response');
  return value as unknown[];
}

const BASE = process.env.API_BASE || 'http://localhost:3000';
// 120 s: each test builds whole journeys (several bcrypt + sequential
// HTTP calls) and the shared VM runs many workers in parallel.
const T = 120000;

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
const get = (p: string, t?: string) => req('GET', p, t);

async function ownerToken(): Promise<string> {
  const pw = process.env.OWNER_PASSWORD;
  if (!pw) throw new Error('OWNER_PASSWORD env var is required');
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone: '01000000000',
    password: pw,
  });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token;
}

let phoneSeq = 0;
async function freshPhoneUser(fullName: string, gender?: 'male' | 'female') {
  fullName = lettersOnlyName(fullName); // R61 letters-only fixture name
  const phone = `010${String(Date.now()).slice(-7)}${phoneSeq++ % 10}`;
  const password = 'F32Vendor2026!';
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password,
    fullName,
    ...(gender ? { gender } : {}),
  });
  expect(status).toBe(201);
  expect(body.code).toBeTruthy();
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  expect([200, 201]).toContain(v.status);
  expect(v.body.token).toBeTruthy();
  return {
    id: v.body.id,
    phone,
    password,
    token: v.body.token,
  };
}

async function categoryId(slug: string): Promise<string> {
  const cats = await get('/categories');
  expect(cats.status).toBe(200);
  const cat = asArray(cats.body).find((c) => c.slug === slug)!;
  expect(cat).toBeTruthy();
  return cat.id;
}

/** A fresh approved vendor owned by a fresh user (optionally gendered),
 *  with one product. Payment details are NOT set here — tests set
 *  them explicitly so each asserts its own shape. */
async function freshVendor(
  slug: string,
  gender?: 'male' | 'female',
  nameSuffix = '',
) {
  // Full name must be 4+ parts (server rule) — 'جديد' is the 4th token.
  const u = await freshPhoneUser(
    `تاجر F32 ${slug} جديد${nameSuffix ? ` ${nameSuffix}` : ''}`,
    gender,
  );
  const catId = await categoryId(slug);
  const nameAr = `متجر F32 ${slug} ${Date.now().toString().slice(-6)}${nameSuffix}`;
  const { status, body } = await req('POST', '/vendors', u.token, {
    nameAr,
    categoryId: catId,
    phone: u.phone,
    city: 'ديرب نجم',
    area: 'وسط البلد',
    lat: 30.751545,
    lng: 31.457491,
  });
  expect([200, 201]).toContain(status);
  const vendorId = body.id;
  const admin = await ownerToken();
  const ap = await req('POST', `/vendors/${vendorId}/approve`, admin, {});
  expect([200, 201]).toContain(ap.status);
  // «ادفع الاشتراك الأول قبل النشر» (أحمد 2026-12-09): التاجر الجديد لا ينشر
  // منتجًا قبل تأكيد دفع أول اشتراك — المالك يسمح بالنشر الأول هنا عشان
  // الاختبار يختبر حقول الدفع مش البوابة.
  const allow = await req(
    'POST',
    `/subscriptions/vendor/${vendorId}/grant-trial`,
    admin,
    { days: 365 },
  );
  expect([200, 201]).toContain(allow.status);
  const pr = await req('POST', `/vendors/${vendorId}/products`, u.token, {
    description: 'وصف منتج اختبار',
    nameAr: 'منتج F32 الأول',
    price: 50,
    stock: 10,
    categoryId: catId,
  });
  expect([200, 201]).toContain(pr.status);
  return { ...u, vendorId, productId: pr.body.id };
}

const FULL_PAYMENT_DETAILS = {
  wallets: { vodafone: '01001234567', etisalat: '01111234567' },
  walletNames: {
    vodafone: 'تاجر افتراضي فودافون',
    etisalat: 'تاجر افتراضي اتصالات',
  },
  instapay: 'f32vendor@instapay',
  instapayName: 'تاجر افتراضي إنستاباي',
  bankAccount: 'EG001234567890123456789',
  // اسم البنك إجباري مع رقم الحساب في أي حفظ جديد (أحمد 2026-12-08) —
  // بلا bankName الحفظ 400 «تحتاج اسم البنك». اسم البنك واسم صاحب
  // الحساب البنكي يظهران للعميل الدافع (فكرة 3، أحمد 2026-12-10)؛
  // المحجوب هو أسماء المحافظ/إنستاباي بس.
  bankName: 'البنك الأهلي المصري',
  bankAccountName: 'تاجر افتراضي بنكي',
};
const FULL_ENABLED = [
  'cash_on_delivery',
  'vodafone_cash',
  'etisalat_cash',
  'instapay',
  'bank_transfer',
];

async function setPaymentDetails(
  vendorId: string,
  token: string,
  details: unknown,
  enabled: string[],
) {
  return req('PATCH', `/vendors/${vendorId}/payment-details`, token, {
    paymentDetails: details,
    enabledPaymentMethods: enabled,
  });
}

/** Guest/public vendor read: NO registered name at all (R35), nor
 *  the internal strike counter. */
function assertNoNames(body: unknown) {
  const json = JSON.stringify(body);
  expect(json).not.toContain('walletNames');
  expect(json).not.toContain('instapayName');
  expect(json).not.toContain('bankAccountName');
  expect(json).not.toContain('تاجر افتراضي');
  expect(json).not.toContain('wrongfulRejectStrikes');
}
/** Live-customer vendor read (فكرة 3، أحمد 2026-12-10): the BANK
 *  holder name IS shown; wallet/InstaPay names + strike counter not. */
function assertLiveCustomerNames(body: unknown) {
  const json = JSON.stringify(body);
  expect(json).not.toContain('walletNames');
  expect(json).not.toContain('instapayName');
  expect(json).not.toContain('تاجر افتراضي فودافون');
  expect(json).not.toContain('تاجر افتراضي اتصالات');
  expect(json).not.toContain('تاجر افتراضي إنستاباي');
  expect(json).toContain('bankAccountName');
  expect(json).toContain('تاجر افتراضي بنكي');
  expect(json).not.toContain('wrongfulRejectStrikes');
}

describe('F32 vendor — S4b payment-name privacy on vendor reads', () => {
  it(
    'F32-V1: guest single + list reads carry no names (and no money)',
    async () => {
      const v = await freshVendor('restaurants');
      const saved = await setPaymentDetails(
        v.vendorId,
        v.token,
        FULL_PAYMENT_DETAILS,
        FULL_ENABLED,
      );
      expect([200, 201]).toContain(saved.status);
      const one = await get(`/vendors/${v.vendorId}`);
      expect(one.status).toBe(200);
      assertNoNames(one.body);
      expect(one.body.paymentDetails).toEqual({});
      const list = await get('/vendors');
      expect(list.status).toBe(200);
      const row = asArray(list.body).find((r) => r.id === v.vendorId)!;
      expect(row).toBeTruthy();
      assertNoNames(row);
      expect(row.paymentDetails).toEqual({});
    },
    T,
  );

  it(
    'F32-V2: vendor himself + owner see the names; live customer sees numbers + bank holder',
    async () => {
      const v = await freshVendor('supermarkets');
      const saved = await setPaymentDetails(
        v.vendorId,
        v.token,
        FULL_PAYMENT_DETAILS,
        FULL_ENABLED,
      );
      expect([200, 201]).toContain(saved.status);
      // The vendor himself.
      const mine = await get(`/vendors/${v.vendorId}`, v.token);
      expect(mine.status).toBe(200);
      expect(mine.body.paymentDetails?.walletNames?.vodafone).toBe(
        'تاجر افتراضي فودافون',
      );
      expect(mine.body.paymentDetails?.instapayName).toBe(
        'تاجر افتراضي إنستاباي',
      );
      // The owner.
      const admin = await ownerToken();
      const own = await get(`/vendors/${v.vendorId}`, admin);
      expect(own.status).toBe(200);
      expect(own.body.paymentDetails?.walletNames?.vodafone).toBe(
        'تاجر افتراضي فودافون',
      );
      // A live customer: one COD order makes him a live customer of this vendor.
      const cust = await freshPhoneUser('عميل F32 اختبار حي');
      const o = await req('POST', '/orders', cust.token, {
        vendorId: v.vendorId,
        items: [{ productId: v.productId, quantity: 1 }],
        deliveryType: 'delivery',
        paymentMethod: 'cash_on_delivery',
        place: 'ديرب نجم',
      });
      expect([200, 201]).toContain(o.status);
      const live = await get(`/vendors/${v.vendorId}`, cust.token);
      expect(live.status).toBe(200);
      // Numbers yes (he pays to them)…
      expect(live.body.paymentDetails?.wallets?.vodafone).toBe('01001234567');
      expect(live.body.paymentDetails?.instapay).toBe('f32vendor@instapay');
      // …bank holder name yes (فكرة 3), wallet/InstaPay names never,
      // and no subscription money / strike counter.
      assertLiveCustomerNames(live.body);
      expect(live.body.commissionPercent).toBeUndefined();
      expect(live.body.subscriptionAmount).toBeUndefined();
      // Payment-methods read for the live customer: values + bank holder.
      const pm = await get(
        `/vendors/${v.vendorId}/payment-methods`,
        cust.token,
      );
      expect(pm.status).toBe(200);
      expect(pm.body.paymentDetails?.wallets?.vodafone).toBe('01001234567');
      assertLiveCustomerNames(pm.body);
      const detail = pm.body.details.find((d) => d.method === 'vodafone_cash')!;
      expect(detail?.value).toBe('01001234567');
    },
    T,
  );

  it(
    'F32-V3: a number without its account-holder name is refused (400); with the name it saves',
    async () => {
      const v = await freshVendor('fashion');
      const noName = await setPaymentDetails(
        v.vendorId,
        v.token,
        {
          wallets: { vodafone: '01001234567' },
        },
        ['cash_on_delivery', 'vodafone_cash'],
      );
      expect(noName.status).toBe(400);
      expect(String(noName.body.message || '')).toContain('vodafone_cash');
      const withName = await setPaymentDetails(
        v.vendorId,
        v.token,
        {
          wallets: { vodafone: '01001234567' },
          walletNames: { vodafone: 'تاجر افتراضي فودافون' },
        },
        ['cash_on_delivery', 'vodafone_cash'],
      );
      expect([200, 201]).toContain(withName.status);
      const mine = await get(`/vendors/${v.vendorId}`, v.token);
      expect(mine.body.paymentDetails?.walletNames?.vodafone).toBe(
        'تاجر افتراضي فودافون',
      );
    },
    T,
  );
});

describe('F32 vendor — display title by profession + gender', () => {
  it(
    'F32-V4: أستاذ / دكتورة / التاجر / التاجرة; unknown gender -> null (neutral fallback)',
    async () => {
      const teacher = await freshVendor('education', 'male');
      const t = await get(`/vendors/${teacher.vendorId}`);
      expect(t.body.ownerTitle).toBe('أستاذ');
      const doctor = await freshVendor('doctors', 'female');
      const d = await get(`/vendors/${doctor.vendorId}`);
      expect(d.body.ownerTitle).toBe('دكتورة');
      const shopkeeper = await freshVendor('restaurants', 'male');
      const s = await get(`/vendors/${shopkeeper.vendorId}`);
      expect(s.body.ownerTitle).toBe('التاجر');
      const shopkeeperF = await freshVendor('restaurants', 'female');
      const sf = await get(`/vendors/${shopkeeperF.vendorId}`);
      expect(sf.body.ownerTitle).toBe('التاجرة');
      // No recorded gender: no title is ever guessed.
      const unknown = await freshVendor('education');
      const u = await get(`/vendors/${unknown.vendorId}`);
      expect(u.body.ownerTitle).toBeNull();
    },
    T,
  );
});

describe('F32 vendor — own reports are scoped to the vendor', () => {
  it(
    'F32-V5: report shows only my lines; another vendor personId -> 403; customer personType -> 403',
    async () => {
      const a = await freshVendor('restaurants', undefined, 'أ');
      const b = await freshVendor('supermarkets', undefined, 'ب');
      const cust = await freshPhoneUser('عميل F32 اختبار تقارير');
      const o = await req('POST', '/orders', cust.token, {
        vendorId: b.vendorId,
        items: [{ productId: b.productId, quantity: 1 }],
        deliveryType: 'delivery',
        paymentMethod: 'cash_on_delivery',
        place: 'ديرب نجم',
      });
      expect([200, 201]).toContain(o.status);
      const orderNumber = o.body.orderNumber;
      expect(orderNumber).toMatch(/^DN-/);
      // B sees his own order in his report…
      const repB = await get('/finance/report', b.token);
      expect(repB.status).toBe(200);
      expect(JSON.stringify(repB.body)).toContain(orderNumber);
      // …A does not see B's order anywhere in his.
      const repA = await get('/finance/report', a.token);
      expect(repA.status).toBe(200);
      expect(JSON.stringify(repA.body)).not.toContain(orderNumber);
      expect(JSON.stringify(repA.body)).not.toContain(b.vendorId);
      // A may not scope to B, nor to a customer.
      const cross = await get(
        `/finance/report?personId=${b.vendorId}`,
        a.token,
      );
      expect(cross.status).toBe(403);
      const custScope = await get(
        '/finance/report?personType=customer',
        a.token,
      );
      expect(custScope.status).toBe(403);
    },
    T,
  );
});

describe('F32 vendor — subscription view carries the owner-set grace', () => {
  it(
    'F32-V6: subscriptionGraceDays is the owner-set value (default 7; 15 after the owner sets it)',
    async () => {
      const v = await freshVendor('restaurants');
      const admin = await ownerToken();
      const view1 = await get(`/subscriptions/vendor/${v.vendorId}`, v.token);
      expect(view1.status).toBe(200);
      expect(view1.body.subscriptionGraceDays).toBe(7);
      try {
        const set = await req('POST', '/admin/config', admin, {
          key: 'subscription_grace_days',
          value: { days: 15 },
        });
        expect([200, 201]).toContain(set.status);
        const view2 = await get(`/subscriptions/vendor/${v.vendorId}`, v.token);
        expect(view2.status).toBe(200);
        expect(view2.body.subscriptionGraceDays).toBe(15);
        // The owner read agrees (same value, same endpoint family).
        const viewOwner = await get(
          `/subscriptions/vendor/${v.vendorId}`,
          admin,
        );
        expect(viewOwner.body.subscriptionGraceDays).toBe(15);
      } finally {
        await req('POST', '/admin/config', admin, {
          key: 'subscription_grace_days',
          value: { days: 7 },
        });
      }
      const view3 = await get(`/subscriptions/vendor/${v.vendorId}`, v.token);
      expect(view3.body.subscriptionGraceDays).toBe(7);
    },
    T,
  );
});

describe('F32 vendor — receipt notification carries the full facts', () => {
  it(
    'F32-V7: vendor notification has amount + reference + Arabic method + customer name + phone',
    async () => {
      const v = await freshVendor('restaurants');
      const saved = await setPaymentDetails(
        v.vendorId,
        v.token,
        FULL_PAYMENT_DETAILS,
        FULL_ENABLED,
      );
      expect([200, 201]).toContain(saved.status);
      const cust = await freshPhoneUser('عميل F ثلاثة اثنان اختبار إيصال');
      const o = await req('POST', '/orders', cust.token, {
        vendorId: v.vendorId,
        items: [{ productId: v.productId, quantity: 1 }],
        deliveryType: 'delivery',
        paymentMethod: 'vodafone_cash',
        place: 'ديرب نجم',
      });
      expect([200, 201]).toContain(o.status);
      const total = Number(o.body.onlinePayableTotal);
      expect(total).toBeGreaterThan(0);
      const rn = `F32-${Date.now()}`;
      const sub = await req(
        'POST',
        `/orders/${o.body.id}/receipt`,
        cust.token,
        {
          method: 'vodafone_cash',
          receiptNumber: rn,
          amount: total,
        },
      );
      expect([200, 201]).toContain(sub.status);
      const notes = await get('/notifications?limit=100', v.token);
      expect(notes.status).toBe(200);
      const list = Array.isArray(notes.body) ? asArray(notes.body) : [];
      const note = list.find((n) => n.titleAr === 'إيصال دفع جديد لطلب')!;
      expect(note).toBeTruthy();
      const text = `${note.titleAr} — ${note.bodyAr}`;
      expect(text).toContain(String(total));
      expect(text).toContain(rn);
      expect(text).toContain('فودافون كاش');
      expect(text).not.toContain('vodafone_cash');
      expect(text).toContain('عميل F ثلاثة اثنان اختبار إيصال');
      expect(text).toContain(cust.phone);
      expect(text).toContain(o.body.orderNumber);
      // The pending row the vendor reviews carries the same facts.
      const pending = await get('/payments/pending-receipts', v.token);
      expect(pending.status).toBe(200);
      const row = asArray(pending.body).find((r) => r.orderId === o.body.id)!;
      expect(row).toBeTruthy();
      expect(row.amount).toBe(total);
      expect(row.receiptNumber).toBe(rn);
      expect(row.method).toBe('vodafone_cash');
      expect(row.customerPhone).toBe(cust.phone);
    },
    T,
  );
});

describe('F32 vendor — onboarding entry point', () => {
  it(
    'F32-V8: register -> approve -> first product',
    async () => {
      const v = await freshVendor('mobiles');
      const mine = await get(`/vendors/${v.vendorId}`, v.token);
      expect(mine.status).toBe(200);
      expect(mine.body.status).toBe('approved');
      expect(mine.body.active).toBe(true);
      const prods = await get(`/vendors/${v.vendorId}/products`);
      expect(prods.status).toBe(200);
      expect(asArray(prods.body).some((p) => p.id === v.productId)).toBe(true);
    },
    T,
  );
});
