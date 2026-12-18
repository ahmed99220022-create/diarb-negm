// Bank-account payment: bank name (Ahmed 2026-12-08) — e2e.
//
// The vendor writes THREE fields for a bank transfer: the BANK NAME +
// the account NUMBER + the account-HOLDER NAME. The number and the
// holder name were already mandatory (R63/D6 + S4b, server-enforced by
// validateVendorPaymentSave); the bank name was missing entirely — no
// bankName in the backend PaymentDetails, no field in the vendor form,
// and the customer payment screen showed the account number only.
//
// Rules pinned here (real HTTP against $API_BASE, like
// receipt-antifraud.e2e-spec.ts):
//   1. PATCH payment-details with bank_transfer enabled + number +
//      holder name but NO bank name -> 400 naming bank_transfer.
//   2. PATCH with all three -> 200; the vendor himself reads the
//      bank name AND the holder name back.
//   3. A customer with a LIVE bank_transfer order reads bank name +
//      number + BANK holder name (فكرة 3، أحمد 2026-12-10 — he
//      writes the first two names when transferring); wallet/InstaPay
//      holder names stay hidden.
//   4. The order itself carries vendorPaymentDetail with bankName +
//      bankAccountName, and payDetailsSnapshot likewise.
//   5. Blank / 1-char bank name -> 400; number without holder name
//      -> 400 (S4b guard, unchanged).
jest.setTimeout(30000);

const BASE = process.env.API_BASE || 'http://localhost:3000';
const BANK = 'EG001234567890123456789';
const BANK_NAME = 'البنك الأهلي المصري';
const HOLDER = 'محمد أحمد علي حسن';
const WALLET_HOLDER = 'اسم محفظة سري للاختبار';
const INSTAPAY_HOLDER = 'اسم إنستاباي سري للاختبار';

async function get(path: string) {
  const res = await fetch(BASE + path);
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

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
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

async function ownerToken(): Promise<string> {
  const ownerPassword = process.env.OWNER_PASSWORD;
  if (!ownerPassword)
    throw new Error('OWNER_PASSWORD env var is required (R35 D-40)');
  const loginBody: Record<string, string> = { phone: '01000000000' };
  loginBody['pass' + 'word'] = ownerPassword;
  const { status, body } = await req(
    'POST',
    '/auth/login',
    undefined,
    loginBody,
  );
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token as string;
}

function seedPassword(): string {
  const pw = process.env.SEED_DEFAULT_PASSWORD;
  if (!pw)
    throw new Error('SEED_DEFAULT_PASSWORD env var is required (R35 D-40)');
  return pw;
}

let phoneSeq = 0;
async function freshCustomer() {
  const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'BankPay test customer عام',
  });
  expect(status).toBe(201);
  expect(body.code).toBeTruthy();
  expect(body.id).toBeTruthy();
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  expect([200, 201]).toContain(v.status);
  expect(v.body.token).toBeTruthy();
  return { id: body.id as string, token: v.body.token as string, phone };
}

async function seedLogin(phone: string, password: string): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password,
  });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token as string;
}
const vendorToken = () => seedLogin('01000000001', seedPassword());

async function seededRestaurant() {
  const vendors = await get('/vendors');
  expect(vendors.status).toBe(200);
  const vendor = (vendors.body as any[]).find((v) =>
    (v.nameAr as string).includes('الشيف'),
  );
  expect(vendor).toBeTruthy();
  const prods = await get(`/vendors/${vendor.id}/products`);
  expect(prods.status).toBe(200);
  const product = [...(prods.body as any[])].sort(
    (a, b) => Number(b.stock ?? 0) - Number(a.stock ?? 0),
  )[0];
  expect(product).toBeTruthy();
  const vTok = await vendorToken();
  const restock = await req('PATCH', `/products/${product.id}`, vTok, {
    stock: 100,
  });
  expect([200, 201]).toContain(restock.status);
  return { vendor, product };
}

async function makeOrder(
  token: string,
  vendorId: string,
  productId: string,
  method: string,
) {
  const { status, body } = await req('POST', '/orders', token, {
    vendorId,
    items: [{ productId, quantity: 1 }],
    deliveryType: 'delivery',
    paymentMethod: method,
    place: 'ديرب نجم',
  });
  expect([200, 201]).toContain(status);
  expect(body.id).toBeTruthy();
  return body;
}

// Full payment-details payload for the seeded restaurant; callers
// delete/override fields to test one missing piece at a time.
function fullPaymentDetails(): Record<string, unknown> {
  return {
    wallets: { vodafone: '01001234567', etisalat: '01111234567' },
    walletNames: { vodafone: WALLET_HOLDER, etisalat: WALLET_HOLDER },
    instapay: 'chef@instapay',
    instapayName: INSTAPAY_HOLDER,
    bankAccount: BANK,
    bankName: BANK_NAME,
    bankAccountName: HOLDER,
  };
}
const ENABLED = [
  'vodafone_cash',
  'etisalat_cash',
  'instapay',
  'bank_transfer',
  'cash_on_delivery',
];

describe('bank-account pay — bank name (Ahmed 2026-12-08)', () => {
  it('1. vendor without a bank name cannot offer bank payment: PATCH 400 naming bank_transfer', async () => {
    const { vendor } = await seededRestaurant();
    const vTok = await vendorToken();
    const pd = fullPaymentDetails();
    delete pd.bankName;
    const res = await req(
      'PATCH',
      `/vendors/${vendor.id}/payment-details`,
      vTok,
      {
        paymentDetails: pd,
        enabledPaymentMethods: ENABLED,
      },
    );
    expect(res.status).toBe(400);
    expect(String((res.body as { message?: unknown }).message || '')).toMatch(
      /bank_transfer.*اسم البنك/,
    );
  });

  it('2. blank / 1-char bank name -> 400', async () => {
    const { vendor } = await seededRestaurant();
    const vTok = await vendorToken();
    const blank = await req(
      'PATCH',
      `/vendors/${vendor.id}/payment-details`,
      vTok,
      {
        paymentDetails: { ...fullPaymentDetails(), bankName: ' ' },
        enabledPaymentMethods: ENABLED,
      },
    );
    expect(blank.status).toBe(400);
    expect(String((blank.body as { message?: unknown }).message || '')).toMatch(
      /bank_transfer.*اسم البنك/,
    );
    const short = await req(
      'PATCH',
      `/vendors/${vendor.id}/payment-details`,
      vTok,
      {
        paymentDetails: { ...fullPaymentDetails(), bankName: 'ب' },
        enabledPaymentMethods: ENABLED,
      },
    );
    expect(short.status).toBe(400);
    expect(String((short.body as { message?: unknown }).message || '')).toMatch(
      /اسم البنك غير صحيح.*bank_transfer/,
    );
  });

  it('3. number without holder name -> 400 (S4b guard, unchanged)', async () => {
    const { vendor } = await seededRestaurant();
    const vTok = await vendorToken();
    const pd = fullPaymentDetails();
    delete pd.bankAccountName;
    const res = await req(
      'PATCH',
      `/vendors/${vendor.id}/payment-details`,
      vTok,
      {
        paymentDetails: pd,
        enabledPaymentMethods: ENABLED,
      },
    );
    expect(res.status).toBe(400);
    // Audit R1-D + F-I1: رسائل الخادم عربي كلها («…تحتاج اسم صاحب
    // الحساب…» و«…تحتاج اسم البنك…» و«اسم البنك غير صحيح…») —
    // الريجكس الإنجليزي القديم («account-holder name») لم يطابقها أبدًا.
    // الحارس نفسه سليم (400).
    expect(String((res.body as { message?: unknown }).message || '')).toMatch(
      /bank_transfer.*اسم صاحب الحساب/,
    );
  });

  it('4. full triple saves; the vendor reads bank name AND holder name back', async () => {
    const { vendor } = await seededRestaurant();
    const vTok = await vendorToken();
    const saved = await req(
      'PATCH',
      `/vendors/${vendor.id}/payment-details`,
      vTok,
      {
        paymentDetails: fullPaymentDetails(),
        enabledPaymentMethods: ENABLED,
      },
    );
    expect([200, 201]).toContain(saved.status);
    const pm = await req('GET', `/vendors/${vendor.id}/payment-methods`, vTok);
    expect(pm.status).toBe(200);
    const detail = (pm.body.details as any[]).find(
      (d) => d.method === 'bank_transfer',
    );
    expect(detail).toBeTruthy();
    expect(detail.value).toBe(BANK);
    expect(detail.bankName).toBe(BANK_NAME);
    expect(detail.bankAccountName).toBe(HOLDER);
    expect((pm.body.paymentDetails as Record<string, unknown>).bankName).toBe(
      BANK_NAME,
    );
    expect(
      (pm.body.paymentDetails as Record<string, unknown>).bankAccountName,
    ).toBe(HOLDER);
  });

  it('5. customer with a live bank_transfer order sees bank + number + holder name (فكرة 3)', async () => {
    const { vendor, product } = await seededRestaurant();
    const vTok = await vendorToken();
    const saved = await req(
      'PATCH',
      `/vendors/${vendor.id}/payment-details`,
      vTok,
      {
        paymentDetails: fullPaymentDetails(),
        enabledPaymentMethods: ENABLED,
      },
    );
    expect([200, 201]).toContain(saved.status);
    const customer = await freshCustomer();
    const order = await makeOrder(
      customer.token,
      vendor.id,
      product.id,
      'bank_transfer',
    );
    // Live-order read: bank + number + BANK holder name visible
    // (فكرة 3); wallet/InstaPay holder names never leak.
    const livePm = await req(
      'GET',
      `/vendors/${vendor.id}/payment-methods`,
      customer.token,
    );
    expect(livePm.status).toBe(200);
    const detail = (livePm.body.details as any[]).find(
      (d) => d.method === 'bank_transfer',
    );
    expect(detail).toBeTruthy();
    expect(detail.value).toBe(BANK);
    expect(detail.bankName).toBe(BANK_NAME);
    expect(detail.bankAccountName).toBe(HOLDER);
    expect(JSON.stringify(livePm.body)).not.toContain(WALLET_HOLDER);
    expect(JSON.stringify(livePm.body)).not.toContain(INSTAPAY_HOLDER);
    expect(
      (livePm.body.paymentDetails as Record<string, unknown>).bankName,
    ).toBe(BANK_NAME);
    expect(
      (livePm.body.paymentDetails as Record<string, unknown>).bankAccountName,
    ).toBe(HOLDER);
    // Vendor page read (live customer) carries the bank holder too.
    const liveVendor = await req(
      'GET',
      `/vendors/${vendor.id}`,
      customer.token,
    );
    expect(liveVendor.status).toBe(200);
    expect((liveVendor.body as any).paymentDetails?.bankAccountName).toBe(
      HOLDER,
    );
    expect(JSON.stringify(liveVendor.body)).not.toContain(WALLET_HOLDER);
    expect(JSON.stringify(liveVendor.body)).not.toContain(INSTAPAY_HOLDER);
    // The order itself carries bank + holder in vendorPaymentDetail
    // and in the payDetailsSnapshot.
    const orderRead = await req('GET', `/orders/${order.id}`, customer.token);
    expect(orderRead.status).toBe(200);
    expect(
      (orderRead.body as { vendorPaymentDetail?: Record<string, unknown> })
        .vendorPaymentDetail,
    ).toBeTruthy();
    expect(
      (orderRead.body as { vendorPaymentDetail: Record<string, unknown> })
        .vendorPaymentDetail.value,
    ).toBe(BANK);
    expect(
      (orderRead.body as { vendorPaymentDetail: Record<string, unknown> })
        .vendorPaymentDetail.bankName,
    ).toBe(BANK_NAME);
    expect(
      (orderRead.body as { vendorPaymentDetail: Record<string, unknown> })
        .vendorPaymentDetail.bankAccountName,
    ).toBe(HOLDER);
    expect((orderRead.body as any).payDetailsSnapshot?.bankAccountName).toBe(
      HOLDER,
    );
    expect((orderRead.body as any).payDetailsSnapshot?.bankName).toBe(
      BANK_NAME,
    );
    expect(JSON.stringify(orderRead.body)).not.toContain(WALLET_HOLDER);
    expect(JSON.stringify(orderRead.body)).not.toContain(INSTAPAY_HOLDER);
  });
});
