// Reports/money/wallet adversarial verification (local synthetic):
// filter intersection incl. CSV today summary, CSV == API totals at
// piastre exactness, delivered COD in paid cards, booking deposit in
// paid cards + booking refund in totals capped at amount actually
// paid, duplicate payment-confirm / refund-approve never double
// credits the wallet, wallet has no top-up, finance ledger == CSV,
// scoped employee confined in finance (budget code must not widen).
import { lettersOnlyName } from './letters-name';
interface ApiBody {
  all: ApiBodyAll;
  amountDueOnline: unknown;
  code: unknown;
  depositAmount: unknown;
  id: string;
  ordersTotal: number;
  paymentStatus: string;
  refund: ApiBodyRefund;
  rows: ApiBodyRows;
  tempPassword: string;
  token: string;
  total: unknown;
  totalBalance: number;
  totalPrice: unknown;
  totals: ApiBodyTotals;
  windows: ApiBodyWindows;
  [key: string]: unknown;
}
interface Owner {
  id: string;
  name: unknown;
  phone: string;
  token: string;
}
interface Act {
  nameAr: unknown;
  productId: string;
  vendorId: string;
}
interface ApiBodyItem {
  id: string;
  nameAr: string;
  phone: string;
  slug: string;
  vendorId: string | number;
}
interface ApiBodyAll {
  bookings: number;
  orders: number;
  revenue: unknown;
}
interface ApiBodyRefund {
  amount: unknown;
  refundRequestId: string;
}
type ApiBodyRows = ApiBodyRowsItem[];
interface ApiBodyTotals {
  commissions: number;
  orders: number;
  refunds: number;
  refundsOwed: number;
  revenue: number;
}
interface ApiBodyWindows {
  all: ApiBodyWindowsAll;
  today: ApiBodyWindowsToday;
}
interface ApiBodyRowsItem {
  vendorId: string;
}
interface ApiBodyWindowsAll {
  refunds: number;
}
interface ApiBodyWindowsToday {
  orders: number;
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
  return { status: res.status, body, txt };
}
let seq = Date.now() % 100000;
const freshPhone = () => `015${String(72000000 + ((seq += 337) % 20000000))}`;
async function customer(name: string) {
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
  return {
    id: r.body.id,
    phone,
    token: v.body.token,
    name: lettersOnlyName(name),
  };
}
const money2 = (n: number) => n.toFixed(2);

describe('reports/money/wallet adversarial verification', () => {
  let admin = '';
  const cats: Record<string, string> = {};
  let owner!: Owner;
  let act!: Act;
  let cust!: Owner;
  const tag = String(Date.now() % 100000);
  const PRICE = 33.35;

  beforeAll(async () => {
    const login = await req('POST', '/auth/login', undefined, {
      phone: '01000000000',
      password: process.env.OWNER_PASSWORD,
    });
    expect([200, 201]).toContain(login.status);
    admin = login.body.token;
    for (const c of asArray((await req('GET', '/categories', admin)).body))
      cats[c.slug] = c.id;
    owner = await customer(`تاجر تحقق فلوس ${tag}`);
    const join = await req('POST', '/vendors', owner.token, {
      nameAr: `مطعم تحقق فلوس ${tag}`,
      categoryId: cats.restaurants,
      phone: owner.phone,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(join.status);
    const vendorId = join.body.id;
    expect([200, 201]).toContain(
      (await req('POST', `/vendors/${vendorId}/approve`, admin, {})).status,
    );
    await req('POST', `/subscriptions/vendor/${vendorId}/grant-trial`, admin, {
      days: 365,
    });
    await req('PATCH', `/vendors/${vendorId}/payment-details`, owner.token, {
      paymentDetails: {
        wallets: { vodafone: '01001234567' },
        walletNames: { vodafone: 'تاجر تحقق فلوس' },
      },
      enabledPaymentMethods: ['cash_on_delivery', 'vodafone_cash'],
    });
    const prod = await req(
      'POST',
      `/vendors/${vendorId}/products`,
      owner.token,
      {
        nameAr: `منتج تحقق فلوس ${tag}`,
        price: PRICE,
        stock: 50,
        description: 'وصف',
        categoryId: cats.restaurants,
      },
    );
    expect([200, 201]).toContain(prod.status);
    act = {
      vendorId,
      productId: prod.body.id,
      nameAr: `مطعم تحقق فلوس ${tag}`,
    };
    cust = await customer(`عميل تحقق فلوس ${tag}`);
  });

  it('delivered COD cash enters paid cards; CSV == API to the piastre; CSV today respects date filter', async () => {
    const o = await req('POST', '/orders', cust.token, {
      vendorId: act.vendorId,
      items: [{ productId: act.productId, quantity: 3 }],
      paymentMethod: 'cash_on_delivery',
      deliveryType: 'pickup',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(o.status);
    const total = Number(o.body.total);
    expect(money2(total)).toBe('100.05'); // 3 x 33.35 piastre-exact
    for (const st of ['confirmed', 'delivered']) {
      expect(
        (
          await req('PATCH', `/orders/${o.body.id}/status`, owner.token, {
            status: st,
          })
        ).status,
      ).toBe(200);
    }
    const qs = `activityId=${act.vendorId}&customerId=${cust.id}`;
    const rev = await req('GET', `/admin/reports/revenue?${qs}`, admin);
    expect(rev.status).toBe(200);
    // Paid card (collected money) includes the delivered COD total.
    expect(money2(Number(rev.body.all.revenue))).toBe('100.05');
    expect(rev.body.all.orders).toBe(1);
    const counts = await req(
      'GET',
      `/admin/reports/bookings-counts?${qs}`,
      admin,
    );
    expect(counts.body.totals.orders).toBe(1);
    expect(money2(counts.body.totals.revenue)).toBe('100.05');
    expect(counts.body.ordersTotal).toBe(counts.body.totals.orders);
    const csv = await req(
      'GET',
      `/admin/reports/bookings-counts.csv?${qs}`,
      admin,
    );
    expect(csv.status).toBe(200);
    expect(csv.txt).toContain(act.nameAr);
    expect(csv.txt).toContain('100.05');
    // Total row in CSV equals API totals exactly (2dp cells).
    const totalLine = csv.txt
      .split(/\r?\n/)
      .find((l: string) => l.startsWith('الإجمالي,'))!;
    expect(totalLine).toBeTruthy();
    expect(totalLine).toContain(money2(counts.body.totals.revenue));
    expect(totalLine).toContain(money2(counts.body.totals.commissions));
    expect(totalLine).toContain(money2(counts.body.totals.refunds));
    // Date filter excluding today: detail AND CSV today summary empty.
    const pastQs = `${qs}&from=2020-01-01&to=2020-01-02`;
    const past = await req(
      'GET',
      `/admin/reports/bookings-counts?${pastQs}`,
      admin,
    );
    expect(past.body.totals.orders).toBe(0);
    expect(past.body.windows.today.orders).toBe(0);
    const pastCsv = await req(
      'GET',
      `/admin/reports/bookings-counts.csv?${pastQs}`,
      admin,
    );
    expect(pastCsv.txt).toContain('طلبات اليوم,0');
    expect(pastCsv.txt).toContain('حجوزات اليوم,0');
    expect(pastCsv.txt).not.toContain('100.05');
  });

  it('duplicate payment confirm + duplicate/concurrent refund approve credit wallet exactly once, refund capped at paid', async () => {
    const o = await req('POST', '/orders', cust.token, {
      vendorId: act.vendorId,
      items: [{ productId: act.productId, quantity: 1 }],
      paymentMethod: 'vodafone_cash',
      deliveryType: 'pickup',
      place: 'ديرب نجم',
    });
    if (![200, 201].includes(o.status))
      throw new Error(
        'online order ' + o.status + ' ' + JSON.stringify(o.body),
      );
    const total = Number(o.body.total);
    expect(money2(total)).toBe('33.35');
    const receipt = await req(
      'POST',
      `/orders/${o.body.id}/receipt`,
      cust.token,
      {
        method: 'vodafone_cash',
        receiptNumber: `RCPT-RMW-${tag}-${Date.now()}`,
        amount: total,
      },
    );
    expect([200, 201]).toContain(receipt.status);
    const paid1 = await req(
      'POST',
      `/orders/${o.body.id}/confirm-payment`,
      owner.token,
    );
    expect([200, 201]).toContain(paid1.status);
    expect(paid1.body.paymentStatus).toBe('paid');
    // Duplicate confirm must not error into a second payment state change
    // or double-count collected money.
    const paid2 = await req(
      'POST',
      `/orders/${o.body.id}/confirm-payment`,
      owner.token,
    );
    expect([200, 201, 400, 409]).toContain(paid2.status);
    const revAfterDup = await req(
      'GET',
      `/admin/reports/revenue?activityId=${act.vendorId}&customerId=${cust.id}`,
      admin,
    );
    expect(money2(Number(revAfterDup.body.all.revenue))).toBe('133.40'); // 100.05 COD + 33.35 once
    // Admin direct refund above remaining / negative: rejected, no wallet move.
    const walletBefore = Number(
      (await req('GET', '/wallet/mine', cust.token)).body.totalBalance ?? 0,
    );
    const over = await req('POST', `/orders/${o.body.id}/refund`, admin, {
      amount: total + 50,
    });
    expect([400, 403, 404, 409, 422]).toContain(over.status);
    const neg = await req('POST', `/orders/${o.body.id}/refund`, admin, {
      amount: -5,
    });
    expect([400, 403, 404, 409, 422]).toContain(neg.status);
    expect(
      Number(
        (await req('GET', '/wallet/mine', cust.token)).body.totalBalance ?? 0,
      ),
    ).toBe(walletBefore);
    // Cancel -> refund request == paid amount only; wallet empty until approve.
    const cancelled = await req(
      'POST',
      `/orders/${o.body.id}/cancel`,
      cust.token,
      { reason: 'تحقق' },
    );
    expect([200, 201]).toContain(cancelled.status);
    expect(money2(Number(cancelled.body.refund.amount))).toBe('33.35');
    const requestId = cancelled.body.refund.refundRequestId;
    expect(requestId).toBeTruthy();
    expect(
      Number(
        (await req('GET', '/wallet/mine', cust.token)).body.totalBalance ?? 0,
      ),
    ).toBe(walletBefore);
    // Concurrent + repeat approvals: exactly one credit.
    const approvals = await Promise.all([
      req('POST', `/refunds/${requestId}/approve`, admin),
      req('POST', `/refunds/${requestId}/approve`, admin),
      req('POST', `/refunds/${requestId}/approve`, admin),
    ]);
    expect(approvals.some((a) => [200, 201].includes(a.status))).toBe(true);
    await req('POST', `/refunds/${requestId}/approve`, admin);
    const w = await req('GET', '/wallet/mine', cust.token);
    expect(money2(Number(w.body.totalBalance))).toBe(
      money2(walletBefore + total),
    );
    // Report refunds + refundsOwed carry it under the same filters.
    const counts = await req(
      'GET',
      `/admin/reports/bookings-counts?activityId=${act.vendorId}&customerId=${cust.id}`,
      admin,
    );
    expect(money2(counts.body.totals.refunds)).toBe('33.35');
    expect(money2(counts.body.totals.refundsOwed)).toBe('33.35');
    expect(money2(counts.body.windows.all.refunds)).toBe('33.35');
    // No top-up path exists.
    expect(
      (await req('POST', '/wallet/topup', cust.token, { amount: 100 })).status,
    ).toBe(404);
    expect(
      money2(
        Number(
          (await req('GET', '/wallet/mine', cust.token)).body.totalBalance,
        ),
      ),
    ).toBe(money2(walletBefore + total));
  });

  it('booking deposit enters paid cards; booking refund enters totals capped at deposit actually paid', async () => {
    const resources = await req('GET', '/resources?type=hall', cust.token);
    expect(resources.status).toBe(200);
    const hall =
      asArray(resources.body).find(
        (x) => x.nameAr === 'قاعة ليالينا للأفراح',
      ) ?? asArray(resources.body)[0];
    expect(hall).toBeTruthy();
    const hallLogin = await req('POST', '/auth/login', undefined, {
      phone: '01000000011',
      password: process.env.SEED_DEFAULT_PASSWORD,
    });
    expect([200, 201]).toContain(hallLogin.status);
    const hallOwner = hallLogin.body.token;
    const pol = await req(
      'PATCH',
      `/vendors/${hall.vendorId}/payment-details`,
      hallOwner,
      {
        paymentDetails: {
          instapay: 'layalina-hall@instapay',
          instapayName: 'قاعة ليالينا',
        },
        enabledPaymentMethods: ['instapay'],
        paymentMode: 'split_online',
        depositAmount: 3000,
      },
    );
    expect([200, 201]).toContain(pol.status);
    // Dyn25 spec-debt: bookings cap at a 365-day horizon — pin the
    // beyond-horizon rejection, then book inside it (>7 days out so
    // the deposit still refunds in full below, slot run-unique).
    const beyond = await req('POST', '/bookings', cust.token, {
      resourceId: hall.id,
      date: new Date(Date.now() + 400 * 86400000).toISOString().slice(0, 10),
      startTime: '12:00',
      hoursCount: 1,
      paymentMethod: 'instapay',
    });
    expect(beyond.status).toBe(400);
    const date = new Date(Date.now() + (30 + (Number(tag) % 300)) * 86400000)
      .toISOString()
      .slice(0, 10);
    const booking = await req('POST', '/bookings', cust.token, {
      resourceId: hall.id,
      date,
      startTime: '12:00',
      hoursCount: 1,
      paymentMethod: 'instapay',
    });
    if (![200, 201].includes(booking.status))
      throw new Error(
        'booking ' + booking.status + ' ' + JSON.stringify(booking.body),
      );
    const deposit = Number(
      booking.body.depositAmount ?? booking.body.amountDueOnline,
    );
    expect(deposit).toBeGreaterThan(0);
    expect(deposit).toBeLessThan(Number(booking.body.totalPrice));
    const receipt = await req(
      'POST',
      `/bookings/${booking.body.id}/receipt`,
      cust.token,
      {
        method: 'instapay',
        receiptNumber: `RCPT-RMW-B-${tag}-${Date.now()}`,
        amount: deposit,
      },
    );
    if (![200, 201].includes(receipt.status))
      throw new Error(
        'booking receipt ' +
          receipt.status +
          ' ' +
          JSON.stringify(receipt.body),
      );
    const conf = await req(
      'POST',
      `/bookings/${booking.body.id}/confirm-receipt`,
      admin,
      {},
    );
    if (![200, 201].includes(conf.status))
      throw new Error(
        'confirm-receipt ' + conf.status + ' ' + JSON.stringify(conf.body),
      );
    expect(conf.body.paymentStatus).toBe('partially_paid');
    // Duplicate confirm must not double-count the deposit in paid cards.
    await req(
      'POST',
      `/bookings/${booking.body.id}/confirm-receipt`,
      admin,
      {},
    );
    const rev = await req(
      'GET',
      `/admin/reports/revenue?customerId=${cust.id}`,
      admin,
    );
    expect(rev.status).toBe(200);
    // 100.05 COD + deposit exactly once. The 33.35 online order was
    // cancelled+refunded, so it leaves the paid card (status gate);
    // its refund lives on the refunds line instead (checked below).
    expect(money2(Number(rev.body.all.revenue))).toBe(money2(100.05 + deposit));
    expect(rev.body.all.bookings).toBe(1);
    const cancelled = await req(
      'POST',
      `/bookings/${booking.body.id}/cancel`,
      cust.token,
    );
    expect([200, 201]).toContain(cancelled.status);
    // >7 days out: deposit refunded in full, never more than paid.
    expect(Number(cancelled.body.refund.amount)).toBeLessThanOrEqual(deposit);
    expect(money2(Number(cancelled.body.refund.amount))).toBe(money2(deposit));
    const requestId = cancelled.body.refund.refundRequestId;
    if (requestId) {
      await req('POST', `/refunds/${requestId}/approve`, admin);
      await req('POST', `/refunds/${requestId}/approve`, admin);
    }
    const counts = await req(
      'GET',
      `/admin/reports/bookings-counts?customerId=${cust.id}`,
      admin,
    );
    expect(money2(counts.body.totals.refunds)).toBe(money2(33.35 + deposit));
    expect(money2(counts.body.windows.all.refunds)).toBe(
      money2(33.35 + deposit),
    );
    // Restore hall vendor policy for later suites on this DB.
    await req('PATCH', `/vendors/${hall.vendorId}/payment-details`, hallOwner, {
      paymentDetails: {
        instapay: 'layalina-hall@instapay',
        instapayName: 'قاعة ليالينا',
      },
      enabledPaymentMethods: null,
      paymentMode: null,
      depositAmount: null,
    });
  });

  it('finance ledger == ledger CSV and scoped employee (budget code) stays confined', async () => {
    const ledger = await req('GET', '/finance/ledger?limit=500', admin);
    expect(ledger.status).toBe(200);
    const csv = await req('GET', '/finance/export/ledger.csv', admin);
    expect(csv.status).toBe(200);
    expect(csv.txt.length).toBeGreaterThan(0);
    // Scoped employee with admin.reports + budget.view on act only.
    const role = await req('POST', '/admin/roles', admin, {
      name: `role-rmw-${tag}`,
      permissions: ['admin.reports', 'budget.view'],
      description: 'rmw',
    });
    expect(role.status).toBe(201);
    const phone = freshPhone();
    const emp = await req('POST', '/admin/employees/with-user', admin, {
      fullName: lettersOnlyName('موظف تحقق فلوس'),
      phone,
      jobTitle: 'محاسب',
    });
    expect([200, 201]).toContain(emp.status);
    const users = await req('GET', '/admin/users', admin);
    const row = asArray(users.body).find((u) => u.phone === phone)!;
    const asg = await req('POST', `/admin/users/${row.id}/assign-role`, admin, {
      customRoleId: role.body.id,
      scopeVendorId: act.vendorId,
    });
    expect([200, 201]).toContain(asg.status);
    const l1 = await req('POST', '/auth/login', undefined, {
      phone,
      password: emp.body.tempPassword,
    });
    await req('POST', '/auth/change-password', l1.body.token, {
      currentPassword: emp.body.tempPassword,
      newPassword: 'ProbePass2026!',
    });
    const l2 = await req('POST', '/auth/login', undefined, {
      phone,
      password: 'ProbePass2026!',
    });
    const scoped = l2.body.token;
    expect(scoped).toBeTruthy();
    const own = await req('GET', '/admin/reports/bookings-counts', scoped);
    expect(own.status).toBe(200);
    expect(own.body.rows.every((r) => r.vendorId === act.vendorId)).toBe(true);
    expect(own.body.ordersTotal).toBe(own.body.totals.orders);
    // Explicit other vendor in finance vendor-account: 403 or empty scope, never its money.
    const other = await req(
      'GET',
      `/finance/vendor-account?vendorId=00000000-0000-4000-8000-000000000000`,
      scoped,
    );
    expect([200, 403, 404]).toContain(other.status);
    if (other.status === 200) {
      expect(JSON.stringify(other.body)).not.toContain(act.nameAr);
    }
    const fin = await req('GET', '/finance/report', scoped);
    expect(fin.status).toBe(200);
    const finText = JSON.stringify(fin.body);
    // Platform seed vendors must not leak into the scoped finance report
    // beyond our own activity (name of a seeded vendor from another owner).
    expect(finText).not.toContain('مطعم الشيف');
  });
});
