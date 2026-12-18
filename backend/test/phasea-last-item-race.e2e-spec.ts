// سباق آخر قطعة (مرحلة أ-2 + دمج أ) — e2e على API+PG حقيقيين:
// طلبان متزامنان على مخزون محدود = 1: واحد بس ينجح، التاني 400،
// والمخزون يقف عند صفر ولا يصير سالبًا (قفل pessimistic_write على
// صف المنتج). والمفتوحة بمخزون صفر: الطلبان ينجحان ولا تنقص.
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
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}
const get = (path: string, token?: string) => req('GET', path, token);

function ownerPassword(): string {
  const pw = process.env.OWNER_PASSWORD;
  if (!pw) throw new Error('OWNER_PASSWORD env var is required');
  return pw;
}
function seedPassword(): string {
  const pw = process.env.SEED_DEFAULT_PASSWORD;
  if (!pw) throw new Error('SEED_DEFAULT_PASSWORD env var is required');
  return pw;
}
async function login(phone: string, password: string): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password,
  });
  expect([200, 201]).toContain(status);
  return body.token as string;
}
let phoneSeq = 0;
async function freshCustomer() {
  const phone = `011${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'عميل سباق آخر قطعة',
  });
  expect(status).toBe(201);
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  expect([200, 201]).toContain(v.status);
  const addr = await req('POST', '/addresses', v.body.token, {
    label: 'البيت',
    city: 'ديرب نجم',
    area: 'ديرب نجم',
    street: 'شارع السباق 1',
    phone,
    isDefault: true,
  });
  expect([200, 201]).toContain(addr.status);
  return { token: v.body.token as string, addressId: addr.body.id as string };
}

describe('phasea last-item race — آخر قطعة والمفتوحة', () => {
  let vendorToken: string;
  let vendorId: string;
  let categoryId: string;
  let limitedProd: any;
  let openProd: any;

  beforeAll(async () => {
    const adminToken = await login('01000000000', ownerPassword());
    vendorToken = await login('01000000001', seedPassword());
    const { body: vendors } = await get('/vendors');
    const rest = (vendors as any[]).find((v) =>
      (v.nameAr as string).includes('الشيف'),
    );
    expect(rest).toBeTruthy();
    vendorId = rest.id;
    categoryId = rest.categoryId;
    const allow = await req(
      'POST',
      `/subscriptions/vendor/${vendorId}/grant-trial`,
      adminToken,
      { days: 365 },
    );
    expect([200, 201]).toContain(allow.status);
    const stamp = Date.now().toString().slice(-8);
    const mk = async (nameAr: string, extra: any) => {
      const r = await req(
        'POST',
        `/vendors/${vendorId}/products`,
        vendorToken,
        {
          description: 'وصف منتج اختبار',
          nameAr,
          categoryId,
          price: 50,
          unit: 'piece',
          ...extra,
        },
      );
      expect([200, 201]).toContain(r.status);
      return r.body;
    };
    limitedProd = await mk(`آخر قطعة ${stamp}`, {
      stock: 1,
      quantityType: 'limited',
    });
    openProd = await mk(`مفتوحة بلا مخزون ${stamp}`, {
      stock: 0,
      quantityType: 'open',
    });
    expect(limitedProd.quantityType).toBe('limited');
    expect(openProd.quantityType).toBe('open');
  }, 120000);

  async function stockOf(productId: string): Promise<number> {
    const { body: prods } = await get(
      `/vendors/${vendorId}/products`,
      vendorToken,
    );
    const p = (prods as any[]).find((x) => x.id === productId);
    expect(p).toBeTruthy();
    return Number(p.stock);
  }
  const order = (c: { token: string; addressId: string }, productId: string) =>
    req('POST', '/orders', c.token, {
      vendorId,
      items: [{ productId, quantity: 1 }],
      addressId: c.addressId,
      deliveryType: 'delivery',
      paymentMethod: 'cash_on_delivery',
      place: 'ديرب نجم',
      useWalletCredit: false,
    });

  test('طلبان متزامنان على آخر قطعة: واحد ينجح وواحد 400 والمخزون صفر', async () => {
    const [c1, c2] = [await freshCustomer(), await freshCustomer()];
    const results = await Promise.all([
      order(c1, limitedProd.id),
      order(c2, limitedProd.id),
    ]);
    const ok = results.filter((r) => [200, 201].includes(r.status));
    const bad = results.filter((r) => r.status === 400);
    expect(ok).toHaveLength(1);
    expect(bad).toHaveLength(1);
    expect(await stockOf(limitedProd.id)).toBe(0);
  }, 60000);

  test('مفتوحة بمخزون صفر: طلبان متزامنان ينجحان والمخزون لا ينقص', async () => {
    const [c1, c2] = [await freshCustomer(), await freshCustomer()];
    const results = await Promise.all([
      order(c1, openProd.id),
      order(c2, openProd.id),
    ]);
    for (const r of results) expect([200, 201]).toContain(r.status);
    expect(await stockOf(openProd.id)).toBe(0);
  }, 60000);
});
