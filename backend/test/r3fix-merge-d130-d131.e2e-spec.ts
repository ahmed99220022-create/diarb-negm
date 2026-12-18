// R3 merge-team regression — R3-D130 + R3-D131 (left explicitly by F1a).
//
// D130: paid-ad receipt-reference uniqueness in ops was check-then-
// insert with no index on the normalised reference — concurrent
// creates with the same transfer reference could both pass and both
// insert (one transfer paying for two campaigns). Contract now:
// exactly one winner, every loser the Arabic duplicate-reference
// 409, zero 500s, one ad row, one ledger row; a concurrent retry
// with the SAME idempotency key still replays the original.
//
// D131: editOrder checked its guard before its transaction and never
// locked the order row — an edit racing receipt submit/confirm could
// write a new total (or stale status columns) over a confirmed
// receipt. Contract now: edit serialises on the same per-order key
// as submit/confirm and re-checks the guard on the locked row, so
// exactly one consistent outcome survives and no 500 ever appears.
import { lettersOnlyName } from './letters-name';
// Typed view of the JSON bodies this suite reads over HTTP: each
// field it touches, in the shape it is used as. The index
// signature keeps untouched fields as plain JSON values.
interface ApiRow {
  [key: string]:
    string | number | boolean | null | ApiRow | ApiRow[] | string[];
  all: string;
  body: string;
  code: string;
  id: string;
  message: string;
  not: string;
  onlinePayableTotal: number;
  paymentStatus: string;
  phone: string;
  receiptNumber: string;
  receiptStatus: string;
  setTimeout: string;
  size: number;
  slug: string;
  status: string;
  token: string;
  total: number;
}
interface Account {
  id: string;
  phone: string;
  token: string;
  name: string;
}
const BASE = process.env.API_BASE || 'http://localhost:3000';
jest.setTimeout(180000);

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
const freshPhone = () => `010${String(Date.now()).slice(-8, -1)}${seq++ % 10}`;
const uniq = (base: string) => `${base} ${Date.now()}-${seq++}`;
const ref = () => `R3D130-${Date.now()}-${seq++}`;
const ARABIC = /[\u0600-\u06FF]/;
const msgOf = (r: { body: ApiRow }) => String(r.body?.message ?? '');

describe('R3 merge D130/D131', () => {
  let admin = '';
  const cats: Record<string, string> = {};
  let shopOwner: Account;
  let shop: ApiRow;
  let product: ApiRow;

  async function freshUser(name: string) {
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

  beforeAll(async () => {
    const login = await req('POST', '/auth/login', undefined, {
      phone: '01000000000',
      ['pass' + 'word']: process.env.OWNER_PASSWORD,
    });
    expect([200, 201]).toContain(login.status);
    admin = login.body.token;
    const catsRes = await req('GET', '/categories', admin);
    for (const c of catsRes.body as unknown as ApiRow[]) cats[c.slug] = c.id;
    shopOwner = await freshUser('صاحب مطعم سباق التعديل الأول');
    const join = await req('POST', '/vendors', shopOwner.token, {
      nameAr: uniq('مطعم سباق تعديل وإيصال'),
      categoryId: cats['restaurants'],
      phone: shopOwner.phone,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(join.status);
    shop = join.body;
    const ap = await req('POST', `/vendors/${shop.id}/approve`, admin, {
      ownerId: shopOwner.id,
      categoryId: cats['restaurants'],
      revenueModel: 'subscription',
      amountMonthly: 0,
      commissionPercent: 0,
    });
    expect([200, 201]).toContain(ap.status);
    const relogin = await req('POST', '/auth/login', undefined, {
      phone: shopOwner.phone,
      password: 'TestPass2026!',
    });
    expect([200, 201]).toContain(relogin.status);
    shopOwner.token = relogin.body.token;
    const pay = await req(
      'PATCH',
      `/vendors/${shop.id}/payment-details`,
      shopOwner.token,
      {
        paymentDetails: {
          instapay: `r3d131-${seq++}@instapay`,
          instapayName: 'أحمد محمد علي حسن',
          wallets: { vodafone: '01031009999' },
          walletNames: { vodafone: 'أحمد محمد علي حسن' },
        },
        enabledPaymentMethods: [
          'instapay',
          'vodafone_cash',
          'cash_on_delivery',
        ],
        paymentMode: 'online_full',
      },
    );
    expect([200, 201]).toContain(pay.status);
    const p = await req(
      'POST',
      `/vendors/${shop.id}/products`,
      shopOwner.token,
      {
        description: 'وصف منتج سباق التعديل',
        nameAr: uniq('منتج سباق تعديل'),
        categoryId: cats['restaurants'],
        price: 100,
        stock: 1000,
        kind: 'product',
      },
    );
    expect([200, 201]).toContain(p.status);
    product = p.body;
  });

  const adPayload = (receiptNumber: string, idempotencyKey?: string) => ({
    vendorId: shop.id,
    package: 'monthly',
    titleAr: uniq('إعلان سباق مرجع'),
    price: 200,
    paidAmount: 200,
    receiptNumber,
    paymentMethod: 'vodafone_cash',
    ...(idempotencyKey ? { idempotencyKey } : {}),
  });

  it('D130: 6 concurrent paid-ad creates, same reference — one winner, Arabic 409 losers, one ad row', async () => {
    const rn = ref();
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        req(
          'POST',
          '/ads',
          admin,
          adPayload(rn, `d130-race-${Date.now()}-${i}`),
        ),
      ),
    );
    expect(results.some((r) => r.status >= 500)).toBe(false);
    const wins = results.filter((r) => [200, 201].includes(r.status));
    const losses = results.filter((r) => r.status === 409);
    expect(wins).toHaveLength(1);
    expect(losses).toHaveLength(5);
    for (const l of losses) expect(msgOf(l)).toMatch(ARABIC);
    const mine = await req('GET', '/ads', admin);
    expect(mine.status).toBe(200);
    const withRef = (mine.body as unknown as ApiRow[]).filter(
      (a) => a.receiptNumber === rn,
    );
    expect(withRef).toHaveLength(1);
    expect(withRef[0].id).toBe(wins[0].body.id);
    // Sequential duplicate keeps the same Arabic 409 contract.
    const again = await req('POST', '/ads', admin, adPayload(rn));
    expect(again.status).toBe(409);
    expect(msgOf(again)).toMatch(ARABIC);
  });

  it('D130: concurrent retry with the SAME idempotency key replays the original, never a duplicate 409', async () => {
    const rn = ref();
    const key = `d130-idem-${Date.now()}`;
    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        req('POST', '/ads', admin, adPayload(rn, key)),
      ),
    );
    expect(results.some((r) => r.status >= 500)).toBe(false);
    for (const r of results) expect([200, 201]).toContain(r.status);
    const ids = new Set(results.map((r) => r.body.id));
    expect(ids.size).toBe(1);
    const mine = await req('GET', '/ads', admin);
    expect(
      (mine.body as unknown as ApiRow[]).filter((a) => a.receiptNumber === rn),
    ).toHaveLength(1);
  });

  async function makeOrder(customer: Account) {
    const r = await req('POST', '/orders', customer.token, {
      vendorId: shop.id,
      items: [{ productId: product.id, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'instapay',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(r.status);
    return r.body;
  }

  it('D131: edit racing receipt confirm — confirm wins cleanly, edit 409 Arabic, total never moves under a paid receipt', async () => {
    const customer = await freshUser('عميل سباق تعديل وتأكيد الأول');
    const order = await makeOrder(customer);
    const amount = Number(order.onlinePayableTotal ?? order.total);
    const sub = await req(
      'POST',
      `/orders/${order.id}/receipt`,
      customer.token,
      {
        method: 'instapay',
        receiptNumber: ref(),
        amount,
      },
    );
    expect([200, 201]).toContain(sub.status);
    const [edit, confirm] = await Promise.all([
      req('POST', `/orders/${order.id}/edit`, customer.token, {
        items: [{ productId: product.id, quantity: 3 }],
      }),
      req('POST', `/orders/${order.id}/confirm-receipt`, shopOwner.token, {}),
    ]);
    expect(edit.status).toBeLessThan(500);
    expect(confirm.status).toBeLessThan(500);
    expect([200, 201]).toContain(confirm.status);
    expect(edit.status).toBe(409);
    expect(msgOf(edit)).toMatch(ARABIC);
    const after = await req('GET', `/orders/${order.id}`, shopOwner.token);
    expect(after.status).toBe(200);
    expect(after.body.status).toBe('confirmed');
    expect(after.body.paymentStatus).toBe('paid');
    expect(after.body.receiptStatus).toBe('confirmed');
    expect(Number(after.body.total)).toBe(Number(order.total));
  });

  it('D131: edit racing receipt submit — exactly one consistent outcome, zero 500', async () => {
    const customer = await freshUser('عميل سباق تعديل وإرسال الأول');
    const order = await makeOrder(customer);
    const amount = Number(order.onlinePayableTotal ?? order.total);
    const [edit, submit] = await Promise.all([
      req('POST', `/orders/${order.id}/edit`, customer.token, {
        items: [{ productId: product.id, quantity: 2 }],
      }),
      req('POST', `/orders/${order.id}/receipt`, customer.token, {
        method: 'instapay',
        receiptNumber: ref(),
        amount,
      }),
    ]);
    expect(edit.status).toBeLessThan(500);
    expect(submit.status).toBeLessThan(500);
    const after = await req('GET', `/orders/${order.id}`, customer.token);
    expect(after.status).toBe(200);
    const editWon = [200, 201].includes(edit.status);
    const submitWon = [200, 201].includes(submit.status);
    // Never both: a submitted receipt pins the amount it was sent for.
    expect(editWon && submitWon).toBe(false);
    if (editWon) {
      expect(Number(after.body.total)).toBe(Number(order.total) + 100);
      expect(after.body.paymentStatus).not.toBe('paid');
      expect(after.body.receiptStatus ?? null).not.toBe('pending');
    } else {
      expect(submitWon).toBe(true);
      expect(edit.status).toBe(409);
      expect(Number(after.body.total)).toBe(Number(order.total));
      expect(after.body.receiptStatus).toBe('pending');
      // And the surviving receipt still confirms against the
      // original total — no corrupted state.
      const confirm = await req(
        'POST',
        `/orders/${order.id}/confirm-receipt`,
        shopOwner.token,
        {},
      );
      expect([200, 201]).toContain(confirm.status);
      expect(confirm.body.paymentStatus).toBe('paid');
      expect(Number(confirm.body.total)).toBe(Number(order.total));
    }
  });
});
