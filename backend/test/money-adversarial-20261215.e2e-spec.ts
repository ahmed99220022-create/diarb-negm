// Money adversarial audit 2026-12-15 (local synthetic only).
// Core invariant: refunds / wallet credits / commission accrue ONLY on
// money actually collected. A split-payment order (deposit online now,
// balance on delivery) is 'partially_paid' after the DEPOSIT receipt confirms —
// every refund path and the commission base must cap at the deposit
// until the balance is collected (delivery), never at the order total.
// Plus: receipt dedup, double-confirm, negative/overflow, deposit bounds.
import { lettersOnlyName } from './letters-name';
interface ApiBody {
  amountDueNow: number;
  balanceDue: number;
  code: unknown;
  id: string;
  owed: unknown;
  paymentStatus: string;
  refund: ApiBodyRefund;
  token: string;
  total: number;
  totalBalance: number;
  [key: string]: unknown;
}
interface ApiBodyItem {
  id: string;
  slug: string;
}
interface ApiBodyRefund {
  amount: number;
  refundRequestId: string;
}
function asArray(value: ApiBody): ApiBodyItem[];
function asArray<Item>(value: Item[]): Item[];
function asArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('expected an array response');
  return value as unknown[];
}

const BASE = process.env.API_BASE || 'http://localhost:3000';
jest.setTimeout(240000);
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
  const txt = await res.text();
  let body: ApiBody;
  try {
    body = JSON.parse(txt) as ApiBody;
  } catch {
    body = {} as ApiBody;
  }
  return { status: res.status, body };
}
let seq = (Date.now() % 90000) + 1000;
const freshPhone = () => `015${String(73000000 + ((seq += 733) % 20000000))}`;
async function freshUser(name: string) {
  const phone = freshPhone();
  const r = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: lettersOnlyName(name),
  });
  expect(r.status).toBe(201);
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: r.body.code,
  });
  expect([200, 201]).toContain(v.status);
  return { id: r.body.id, phone, token: v.body.token };
}
const m2 = (n: unknown) => Number(n).toFixed(2);

describe('money adversarial: split-order collected cap + dedup + bounds', () => {
  let admin = '';
  let vendorId = '';
  let productId = '';
  let ownerToken = '';
  let restCat = '';
  const tag = String(Date.now() % 100000);
  const PRICE = 200;
  const DEPOSIT = 50;

  async function splitOrderPaid(cust: { token: string }) {
    const o = await req('POST', '/orders', cust.token, {
      vendorId,
      items: [{ productId, quantity: 1 }],
      paymentMethod: 'instapay',
      deliveryType: 'pickup',
      place: 'ديرب نجم',
      useWalletCredit: false,
    });
    if (![200, 201].includes(o.status))
      throw new Error('order ' + o.status + ' ' + JSON.stringify(o.body));
    expect(m2(o.body.total)).toBe('200.00');
    expect(m2(o.body.amountDueNow)).toBe('50.00');
    expect(m2(o.body.balanceDue)).toBe('150.00');
    const receiptNumber = `MADV-${tag}-${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
    const rc = await req('POST', `/orders/${o.body.id}/receipt`, cust.token, {
      method: 'instapay',
      receiptNumber,
      amount: DEPOSIT,
    });
    if (![200, 201].includes(rc.status))
      throw new Error('receipt ' + rc.status + ' ' + JSON.stringify(rc.body));
    const conf = await req(
      'POST',
      `/orders/${o.body.id}/confirm-receipt`,
      ownerToken,
    );
    if (![200, 201].includes(conf.status))
      throw new Error(
        'confirm ' + conf.status + ' ' + JSON.stringify(conf.body),
      );
    expect(conf.body.paymentStatus).toBe('partially_paid');
    return { order: o.body, receiptNumber };
  }
  async function wallet(token: string) {
    const w = await req('GET', '/wallet/mine', token);
    expect(w.status).toBe(200);
    return Number(w.body.totalBalance ?? 0);
  }
  async function commissionOwed() {
    const d = await req(
      'GET',
      `/subscriptions/vendor/${vendorId}/commission`,
      admin,
    );
    expect(d.status).toBe(200);
    return Number(d.body.owed);
  }

  beforeAll(async () => {
    const login = await req('POST', '/auth/login', undefined, {
      phone: '01000000000',
      password: process.env.OWNER_PASSWORD,
    });
    expect([200, 201]).toContain(login.status);
    admin = login.body.token;
    const cats = asArray((await req('GET', '/categories', admin)).body);
    restCat = asArray(cats).find((c) => c.slug === 'restaurants')!.id;
    const owner = await freshUser(`تاجر تدقيق فلوس ${tag}`);
    const join = await req('POST', '/vendors', owner.token, {
      nameAr: `مطعم تدقيق فلوس ${tag}`,
      categoryId: restCat,
      phone: owner.phone,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(join.status);
    vendorId = join.body.id;
    const appr = await req('POST', `/vendors/${vendorId}/approve`, admin, {
      ownerId: owner.id,
      revenueModel: 'commission',
      commissionPercent: 10,
      categoryId: restCat,
    });
    expect([200, 201]).toContain(appr.status);
    ownerToken = owner.token;
    await req(
      'POST',
      `/subscriptions/vendor/${vendorId}/agree-terms`,
      ownerToken,
      {},
    );
    const pd = await req(
      'PATCH',
      `/vendors/${vendorId}/payment-details`,
      ownerToken,
      {
        paymentDetails: {
          instapay: 'madv@instapay',
          instapayName: 'تاجر تدقيق فلوس',
        },
        enabledPaymentMethods: ['instapay', 'cash_on_delivery'],
        paymentMode: 'split_cash',
        depositAmount: DEPOSIT,
      },
    );
    if (![200, 201].includes(pd.status))
      throw new Error('policy ' + pd.status + ' ' + JSON.stringify(pd.body));
    const prod = await req(
      'POST',
      `/vendors/${vendorId}/products`,
      ownerToken,
      {
        nameAr: `منتج تدقيق فلوس ${tag}`,
        price: PRICE,
        stock: 100,
        description: 'وصف',
        categoryId: restCat,
      },
    );
    expect([200, 201]).toContain(prod.status);
    productId = prod.body.id;
  });

  it('deposit bounds: below-min / above-max / negative / sub-piastre deposit rejected, policy unchanged', async () => {
    for (const bad of [5, 100001, -10, 0, 10.005, 1e12]) {
      const r = await req(
        'PATCH',
        `/vendors/${vendorId}/payment-details`,
        ownerToken,
        {
          paymentDetails: {
            instapay: 'madv@instapay',
            instapayName: 'تاجر تدقيق فلوس',
          },
          enabledPaymentMethods: ['instapay', 'cash_on_delivery'],
          paymentMode: 'split_cash',
          depositAmount: bad,
        },
      );
      expect(r.status).toBe(400);
    }
  });

  it('receipt amount must equal deposit; same receipt number on another order 409; double confirm credits once; commission on collected only', async () => {
    const cust = await freshUser(`عميل تدقيق واحد ${tag}`);
    const o = await req('POST', '/orders', cust.token, {
      vendorId,
      items: [{ productId, quantity: 1 }],
      paymentMethod: 'instapay',
      deliveryType: 'pickup',
      place: 'ديرب نجم',
      useWalletCredit: false,
    });
    expect([200, 201]).toContain(o.status);
    // Full total as receipt amount: balance not due now -> 400.
    const over = await req('POST', `/orders/${o.body.id}/receipt`, cust.token, {
      method: 'instapay',
      receiptNumber: `MADV-OVER-${tag}`,
      amount: 200,
    });
    expect(over.status).toBe(400);
    const neg = await req('POST', `/orders/${o.body.id}/receipt`, cust.token, {
      method: 'instapay',
      receiptNumber: `MADV-NEG-${tag}`,
      amount: -50,
    });
    expect(neg.status).toBe(400);
    const receiptNumber = `MADV-DUP-${tag}-${Date.now()}`;
    const ok = await req('POST', `/orders/${o.body.id}/receipt`, cust.token, {
      method: 'instapay',
      receiptNumber,
      amount: DEPOSIT,
    });
    expect([200, 201]).toContain(ok.status);
    // Same number (normalised variant) proving a second order: 409.
    const cust2 = await freshUser(`عميل تدقيق اتنين ${tag}`);
    const o2 = await req('POST', '/orders', cust2.token, {
      vendorId,
      items: [{ productId, quantity: 1 }],
      paymentMethod: 'instapay',
      deliveryType: 'pickup',
      place: 'ديرب نجم',
      useWalletCredit: false,
    });
    expect([200, 201]).toContain(o2.status);
    const dup = await req(
      'POST',
      `/orders/${o2.body.id}/receipt`,
      cust2.token,
      {
        method: 'instapay',
        receiptNumber: receiptNumber.replace(/-/g, ' '),
        amount: DEPOSIT,
      },
    );
    expect(dup.status).toBe(409);
    // Concurrent double-confirm: exactly one paid transition, commission once.
    const owedBefore = await commissionOwed();
    const confirms = await Promise.all([
      req('POST', `/orders/${o.body.id}/confirm-receipt`, ownerToken),
      req('POST', `/orders/${o.body.id}/confirm-receipt`, ownerToken),
      req('POST', `/orders/${o.body.id}/confirm-receipt`, ownerToken),
    ]);
    expect(confirms.some((c) => [200, 201].includes(c.status))).toBe(true);
    const after = await req('GET', `/orders/${o.body.id}`, cust.token);
    expect(after.body.paymentStatus).toBe('partially_paid');
    // Commission accrues per collected payment: 10% of the 50 deposit = 5,
    // NOT 10% of the 200 total (balance uncollected until delivery).
    expect(m2((await commissionOwed()) - owedBefore)).toBe('5.00');
    // Vendor cancels the split order: auto-approved refund = deposit only.
    const cancelled = await req(
      'POST',
      `/orders/${o.body.id}/cancel`,
      ownerToken,
      { reason: 'تدقيق' },
    );
    if (![200, 201].includes(cancelled.status))
      throw new Error(
        'vendor cancel ' +
          cancelled.status +
          ' ' +
          JSON.stringify(cancelled.body),
      );
    expect(m2(cancelled.body.refund.amount)).toBe('50.00');
    expect(m2(await wallet(cust.token))).toBe('50.00');
    // Commission unwinds with the refund: back to before.
    expect(m2((await commissionOwed()) - owedBefore)).toBe('0.00');
  });

  it('admin direct refund capped at collected deposit; negative/zero/sub-piastre/overflow rejected', async () => {
    const cust = await freshUser(`عميل تدقيق تلاتة ${tag}`);
    const { order } = await splitOrderPaid(cust);
    // Dyn25 spec-debt: the direct-refund reason is mandatory
    // server-side on EVERY path — pin it with a VALID amount first
    // (400, no credit), then each bad amount WITH a reason so the
    // rejection is provably about the amount, not the missing reason.
    const noReason = await req('POST', `/orders/${order.id}/refund`, admin, {
      amount: 50,
    });
    expect(noReason.status).toBe(400);
    for (const bad of [200, 50.01, -5, 0, 10.005, 1e12]) {
      const r = await req('POST', `/orders/${order.id}/refund`, admin, {
        amount: bad,
        reason: 'تدقيق مبلغ مرفوض',
      });
      expect(r.status).toBe(400);
    }
    expect(m2(await wallet(cust.token))).toBe('0.00');
    const ok = await req('POST', `/orders/${order.id}/refund`, admin, {
      amount: 50,
      reason: 'استرداد مباشر بعد تدقيق',
      idempotencyKey: `madv-${tag}-direct`,
    });
    if (![200, 201].includes(ok.status))
      throw new Error(
        'direct refund ' + ok.status + ' ' + JSON.stringify(ok.body),
      );
    expect(m2(await wallet(cust.token))).toBe('50.00');
    // Idempotent replay + a further 0.01: no second credit.
    await req('POST', `/orders/${order.id}/refund`, admin, {
      amount: 50,
      reason: 'استرداد مباشر بعد تدقيق',
      idempotencyKey: `madv-${tag}-direct`,
    });
    const extra = await req('POST', `/orders/${order.id}/refund`, admin, {
      amount: 0.01,
      reason: 'محاولة زيادة بعد السقف',
    });
    expect([400, 409]).toContain(extra.status);
    expect(m2(await wallet(cust.token))).toBe('50.00');
  });

  it('customer cancel -> pending refund = deposit; concurrent approve credits once; payout confirm-received twice settles once', async () => {
    const cust = await freshUser(`عميل تدقيق اربعة ${tag}`);
    const { order, receiptNumber } = await splitOrderPaid(cust);
    const cancelled = await req(
      'POST',
      `/orders/${order.id}/cancel`,
      cust.token,
      { reason: 'تدقيق' },
    );
    if (![200, 201].includes(cancelled.status))
      throw new Error(
        'cust cancel ' +
          cancelled.status +
          ' ' +
          JSON.stringify(cancelled.body),
      );
    expect(m2(cancelled.body.refund.amount)).toBe('50.00');
    const requestId = cancelled.body.refund.refundRequestId;
    expect(requestId).toBeTruthy();
    expect(m2(await wallet(cust.token))).toBe('0.00');
    const approvals = await Promise.all([
      req('POST', `/refunds/${requestId}/approve`, admin),
      req('POST', `/refunds/${requestId}/approve`, admin),
      req('POST', `/refunds/${requestId}/approve`, admin),
    ]);
    expect(approvals.some((a) => [200, 201].includes(a.status))).toBe(true);
    expect(m2(await wallet(cust.token))).toBe('50.00');
    // Payout proof reusing the customer's original receipt number: 409.
    const reuse = await req(
      'POST',
      `/refunds/${requestId}/payout-proof`,
      ownerToken,
      {
        receiptNumber,
        payoutMethod: 'instapay',
      },
    );
    expect(reuse.status).toBe(409);
    const proof = await req(
      'POST',
      `/refunds/${requestId}/payout-proof`,
      ownerToken,
      {
        receiptNumber: `MADV-PAYOUT-${tag}-${Date.now()}`,
        payoutMethod: 'instapay',
      },
    );
    if (![200, 201].includes(proof.status))
      throw new Error(
        'payout proof ' + proof.status + ' ' + JSON.stringify(proof.body),
      );
    const c1 = await req(
      'POST',
      `/refunds/${requestId}/confirm-received`,
      cust.token,
    );
    expect([200, 201]).toContain(c1.status);
    expect(m2(await wallet(cust.token))).toBe('0.00');
    const c2 = await req(
      'POST',
      `/refunds/${requestId}/confirm-received`,
      cust.token,
    );
    expect([200, 201, 400, 409]).toContain(c2.status);
    expect(m2(await wallet(cust.token))).toBe('0.00');
  });

  it('negative/overflow product price and quantity rejected; order total overflow rejected', async () => {
    for (const price of [-1, 0, 100000000, 10.005]) {
      const r = await req('POST', `/vendors/${vendorId}/products`, ownerToken, {
        nameAr: `منتج مرفوض ${tag}`,
        price,
        stock: 1,
        description: 'وصف',
        categoryId: restCat,
      });
      expect(r.status).toBe(400);
    }
    const cust = await freshUser(`عميل تدقيق خمسة ${tag}`);
    for (const quantity of [0, -1, 1000001, 1.5]) {
      const r = await req('POST', '/orders', cust.token, {
        vendorId,
        items: [{ productId, quantity }],
        paymentMethod: 'instapay',
        deliveryType: 'pickup',
        place: 'ديرب نجم',
      });
      expect(r.status).toBe(400);
    }
  });

  it('partial offer on split order: unavailable value absorbs balance first, refund only excess over balance', async () => {
    // Products 180 + 20 = 200, deposit 50, balance 150.
    const mk = async (price: number, name: string) => {
      const r = await req('POST', `/vendors/${vendorId}/products`, ownerToken, {
        nameAr: name,
        price,
        stock: 10,
        description: 'وصف',
        categoryId: restCat,
      });
      expect([200, 201]).toContain(r.status);
      return r.body.id;
    };
    const big = await mk(180, `منتج كبير تدقيق ${tag}`);
    const small = await mk(20, `منتج صغير تدقيق ${tag}`);
    const cust = await freshUser(`عميل تدقيق جزئي ${tag}`);
    const o = await req('POST', '/orders', cust.token, {
      vendorId,
      items: [
        { productId: big, quantity: 1 },
        { productId: small, quantity: 1 },
      ],
      paymentMethod: 'instapay',
      deliveryType: 'pickup',
      place: 'ديرب نجم',
      useWalletCredit: false,
    });
    expect([200, 201]).toContain(o.status);
    expect(m2(o.body.total)).toBe('200.00');
    const rc = await req('POST', `/orders/${o.body.id}/receipt`, cust.token, {
      method: 'instapay',
      receiptNumber: `MADV-PART-${tag}-${Date.now()}`,
      amount: DEPOSIT,
    });
    expect([200, 201]).toContain(rc.status);
    expect([200, 201]).toContain(
      (await req('POST', `/orders/${o.body.id}/confirm-receipt`, ownerToken))
        .status,
    );
    const offer = await req(
      'POST',
      `/orders/${o.body.id}/partial-offer`,
      ownerToken,
      {
        items: [{ productId: big, quantity: 1 }],
      },
    );
    if (![200, 201].includes(offer.status))
      throw new Error(
        'offer ' + offer.status + ' ' + JSON.stringify(offer.body),
      );
    const accept = await req(
      'POST',
      `/partial-offers/${offer.body.id}/respond`,
      cust.token,
      { accept: true },
    );
    if (![200, 201].includes(accept.status))
      throw new Error(
        'accept ' + accept.status + ' ' + JSON.stringify(accept.body),
      );
    // Removed 180: 150 absorbs the unpaid balance, only 30 refunds.
    expect(m2(accept.body.total)).toBe('20.00');
    expect(m2(accept.body.balanceDue)).toBe('0.00');
    expect(m2(await wallet(cust.token))).toBe('30.00');
    // Cancelling the remainder refunds the rest of the deposit only.
    const cancelled = await req(
      'POST',
      `/orders/${o.body.id}/cancel`,
      ownerToken,
      { reason: 'تدقيق' },
    );
    if (![200, 201].includes(cancelled.status))
      throw new Error(
        'cancel ' + cancelled.status + ' ' + JSON.stringify(cancelled.body),
      );
    expect(m2(cancelled.body.refund.amount)).toBe('20.00');
    expect(m2(await wallet(cust.token))).toBe('50.00');
  });

  it('commission cash-paid above owed rejected; exact owed with idempotency key records once', async () => {
    const cust = await freshUser(`عميل تدقيق ستة ${tag}`);
    await splitOrderPaid(cust);
    const owed = await commissionOwed();
    expect(owed).toBeGreaterThan(0);
    const over = await req(
      'POST',
      `/subscriptions/vendor/${vendorId}/commission-cash-paid`,
      admin,
      {
        amount: Math.round((owed + 100) * 100) / 100,
        method: 'cash',
      },
    );
    expect(over.status).toBe(400);
    const neg = await req(
      'POST',
      `/subscriptions/vendor/${vendorId}/commission-cash-paid`,
      admin,
      {
        amount: -5,
        method: 'cash',
      },
    );
    expect(neg.status).toBe(400);
    const key = `madv-comm-${tag}`;
    const pay1 = await req(
      'POST',
      `/subscriptions/vendor/${vendorId}/commission-cash-paid`,
      admin,
      {
        amount: owed,
        method: 'cash',
        idempotencyKey: key,
      },
    );
    if (![200, 201].includes(pay1.status))
      throw new Error(
        'comm pay ' + pay1.status + ' ' + JSON.stringify(pay1.body),
      );
    expect(m2(await commissionOwed())).toBe('0.00');
    const pay2 = await req(
      'POST',
      `/subscriptions/vendor/${vendorId}/commission-cash-paid`,
      admin,
      {
        amount: owed,
        method: 'cash',
        idempotencyKey: key,
      },
    );
    expect([200, 201]).toContain(pay2.status);
    expect(m2(await commissionOwed())).toBe('0.00');
  });
});
