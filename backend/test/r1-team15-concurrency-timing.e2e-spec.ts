// R1 team15 — concurrency/timing defects found on main 03a8caa:
// 1) 1-hour receipt escalation: 8 concurrent sweeps escalated the
//    same pending receipt 8 times (8 owner bells) — the guard stamp
//    was written AFTER notifying, unconditionally. Now an atomic
//    claim (pending + unstamped) picks one winner.
// 2) Booking reschedule read the booking outside its transaction
//    and saved the stale row: a cancel that landed while the
//    reschedule waited on the resource advisory lock was overwritten
//    — the cancelled booking came back alive at the new time. Now
//    the row is locked + re-read in-transaction, non-active = 409.
// 3) Booking complete saved a stale row the same way vs a racing
//    cancel (completed + refund together). Now a conditional
//    confirmed->completed claim; only the winner audits/notifies.
// Real HTTP against $API_BASE on a fresh seeded DB; the two booking
// races are made deterministic with a direct DB lock (E2E_DB_*,
// same pattern as stale-orders.e2e-spec.ts).
import { lettersOnlyName } from './letters-name';

/**
 * Shape of the JSON objects this suite reads from the API: every field
 * the suite touches, typed as the suite uses it. List endpoints return
 * ApiBody[] (cast at the call site); nested objects reuse this shape.
 */
interface ApiBody {
  [key: string]: unknown;
  code: string;
  data: ApiBody;
  escalated: number;
  id: string;
  items: ApiBody[];
  length: number;
  onlinePayableTotal: number;
  orderId: string;
  phone: string;
  slug: string;
  status: string;
  titleAr: string;
  token: string;
  total: number;
  totalPrice: number;
}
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
  return {
    status: res.status,
    body: (await res.json().catch(() => ({}))) as ApiBody,
  };
}
const phone = () =>
  '010' + String(Math.floor(10000000 + Math.random() * 89999999));
let seq = 0;
const uniq = (s: string) => `${s} ${Date.now()}-${seq++}`;
async function freshUser(name: string) {
  name = lettersOnlyName(name); // R61 letters-only fixture name
  const ph = phone();
  const r = await req('POST', '/auth/register', undefined, {
    phone: ph,
    password: 'TestPass2026!',
    fullName: `${name} الأول الثاني الثالث`,
  });
  expect(r.status).toBe(201);
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone: ph,
    code: r.body.code,
  });
  expect([200, 201]).toContain(v.status);
  return { id: r.body.id, phone: ph, token: v.body.token };
}
async function dbClient() {
  const { Client } = (await import('pg')) as unknown as {
    Client: new (config: Record<string, unknown>) => {
      connect: () => Promise<void>;
      query: (sql: string, params?: unknown[]) => Promise<unknown>;
      end: () => Promise<void>;
    };
  };
  const client = new Client({
    host: process.env.E2E_DB_HOST || '127.0.0.1',
    port: Number(process.env.E2E_DB_PORT || '5531'),
    user: process.env.E2E_DB_USER || 'diarbnegm',
    database: process.env.E2E_DB_NAME || 'diarbnegm_staleorders',
  });
  await client.connect();
  return client;
}

describe('R1 team15 — escalation claim + booking stale-save races', () => {
  let admin = '';
  const cats: Record<string, string> = {};

  async function makeVendor(
    owner: Awaited<ReturnType<typeof freshUser>>,
    slug: string,
    name: string,
  ) {
    const join = await req('POST', '/vendors', owner.token, {
      nameAr: name,
      categoryId: cats[slug],
      phone: owner.phone,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.75,
      lng: 31.45,
    });
    expect([200, 201]).toContain(join.status);
    const ap = await req('POST', `/vendors/${join.body.id}/approve`, admin, {
      categoryId: cats[slug],
      revenueModel: 'subscription',
      amountMonthly: 0,
      commissionPercent: 0,
    });
    expect([200, 201]).toContain(ap.status);
    const pd = await req(
      'PATCH',
      `/vendors/${join.body.id}/payment-details`,
      owner.token,
      {
        paymentDetails: {
          instapay: 'team15@instapay',
          instapayName: 'صاحب نشاط',
        },
        enabledPaymentMethods: ['instapay', 'cash_on_delivery'],
      },
    );
    expect([200, 201]).toContain(pd.status);
    return join.body;
  }

  beforeAll(async () => {
    const login = await req('POST', '/auth/login', undefined, {
      phone: '01000000000',
      password: process.env.OWNER_PASSWORD,
    });
    expect([200, 201]).toContain(login.status);
    admin = login.body.token;
    for (const c of (await req('GET', '/categories', admin))
      .body as unknown as ApiBody[])
      cats[c.slug] = c.id;
  });

  it('escalate x8 concurrent: exactly one escalation, one owner bell', async () => {
    const owner = await freshUser('صاحب محل تصعيد');
    const shop = await makeVendor(owner, 'restaurants', uniq('مطعم تصعيد'));
    const prod = await req(
      'POST',
      `/vendors/${shop.id}/products`,
      owner.token,
      {
        description: 'وصف',
        nameAr: uniq('منتج تصعيد'),
        categoryId: cats['restaurants'],
        price: 100,
        stock: 100,
        kind: 'product',
      },
    );
    const cust = await freshUser('عميل تصعيد');
    const order = await req('POST', '/orders', cust.token, {
      vendorId: shop.id,
      items: [{ productId: prod.body.id, quantity: 1 }],
      deliveryType: 'pickup',
      paymentMethod: 'instapay',
    });
    expect([200, 201]).toContain(order.status);
    const sub = await req(
      'POST',
      `/orders/${order.body.id}/receipt`,
      cust.token,
      {
        method: 'instapay',
        receiptNumber: `T15-ESC-${Date.now()}`,
        amount: Number(order.body.onlinePayableTotal ?? order.body.total),
      },
    );
    expect([200, 201]).toContain(sub.status);
    const bellsOf = async () => {
      const r = await req('GET', '/notifications?limit=100', admin);
      const items = Array.isArray(r.body)
        ? (r.body as unknown as ApiBody[])
        : (r.body.items ?? []);
      return items.filter(
        (n: ApiBody) =>
          n.data?.orderId === order.body.id &&
          String(n.titleAr).includes('تصعيد'),
      ).length;
    };
    expect(await bellsOf()).toBe(0);
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        req('POST', '/payments/admin/escalate-stale-receipts', admin, {
          olderThanHours: 0,
        }),
      ),
    );
    for (const r of results) expect([200, 201]).toContain(r.status);
    expect(results.reduce((s, r) => s + Number(r.body.escalated ?? 0), 0)).toBe(
      1,
    );
    expect(await bellsOf()).toBe(1);
    // A later sweep is a no-op for this receipt.
    const again = await req(
      'POST',
      '/payments/admin/escalate-stale-receipts',
      admin,
      { olderThanHours: 0 },
    );
    expect(Number(again.body.escalated ?? 0)).toBe(0);
  });

  it('reschedule blocked on the resource lock + cancel: cancelled stays cancelled (no resurrection)', async () => {
    const owner = await freshUser('صاحب ملعب نقل');
    const vendor = await makeVendor(owner, 'sports', uniq('ملعب نقل'));
    const resource = await req(
      'POST',
      `/resources/vendor/${vendor.id}`,
      owner.token,
      {
        categoryId: cats['sports'],
        type: 'field',
        nameAr: uniq('ملعب'),
        pricePerUnit: 100,
        workingHours: { from: '00:00', to: '23:59', slotMinutes: 60 },
      },
    );
    expect([200, 201]).toContain(resource.status);
    const cust = await freshUser('حاجز نقل');
    const date = new Date(Date.now() + 9 * 86400000).toISOString().slice(0, 10);
    const booking = await req('POST', '/bookings', cust.token, {
      resourceId: resource.body.id,
      vendorId: vendor.id,
      date,
      startTime: '18:00',
      hoursCount: 1,
      paymentMethod: 'instapay',
    });
    expect([200, 201]).toContain(booking.status);
    const db = await dbClient();
    try {
      await db.query('BEGIN');
      await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `booking:${resource.body.id}:${date}`,
      ]);
      const reschedP = req(
        'POST',
        `/bookings/${booking.body.id}/reschedule`,
        owner.token,
        { date, startTime: '19:00' },
      );
      await new Promise((r) => setTimeout(r, 3000)); // reschedule blocks on the advisory lock
      // Cancel while the reschedule is blocked. Before the fix the
      // cancel committed and the reschedule then saved its stale
      // row over it (final: awaiting_payment_confirmation 19:00).
      // Now the reschedule holds the booking row lock first, so the
      // two serialise: whichever order they commit in, the final
      // state is cancelled — never resurrected.
      const cancelP = req(
        'POST',
        `/bookings/${booking.body.id}/cancel`,
        cust.token,
        { reason: 'إلغاء أثناء النقل' },
      );
      await new Promise((r) => setTimeout(r, 3000));
      await db.query('COMMIT');
      const [resched, cancel] = await Promise.all([reschedP, cancelP]);
      expect([200, 201]).toContain(cancel.status);
      expect(resched.status).toBeLessThan(500);
      const after = await req(
        'GET',
        `/bookings/${booking.body.id}`,
        cust.token,
      );
      expect(after.body.status).toBe('cancelled');
      // And a sequential reschedule of the cancelled booking refuses.
      const late = await req(
        'POST',
        `/bookings/${booking.body.id}/reschedule`,
        owner.token,
        { date, startTime: '20:00' },
      );
      expect([400, 409]).toContain(late.status);
    } finally {
      await db.query('ROLLBACK').catch(() => undefined);
      await db.end();
    }
  });

  it('complete vs cancel behind a row lock: exactly one wins, final state matches the winner', async () => {
    const owner = await freshUser('صاحب ملعب إكمال');
    const vendor = await makeVendor(owner, 'sports', uniq('ملعب إكمال'));
    const resource = await req(
      'POST',
      `/resources/vendor/${vendor.id}`,
      owner.token,
      {
        categoryId: cats['sports'],
        type: 'field',
        nameAr: uniq('ملعب'),
        pricePerUnit: 100,
        workingHours: { from: '00:00', to: '23:59', slotMinutes: 60 },
      },
    );
    const cust = await freshUser('حاجز إكمال');
    const date = new Date(Date.now() + 10 * 86400000)
      .toISOString()
      .slice(0, 10);
    const booking = await req('POST', '/bookings', cust.token, {
      resourceId: resource.body.id,
      vendorId: vendor.id,
      date,
      startTime: '18:00',
      hoursCount: 1,
      paymentMethod: 'instapay',
    });
    expect([200, 201]).toContain(booking.status);
    const sub = await req(
      'POST',
      `/bookings/${booking.body.id}/receipt`,
      cust.token,
      {
        method: 'instapay',
        receiptNumber: `T15-CMP-${Date.now()}`,
        amount: Number(booking.body.totalPrice),
      },
    );
    expect([200, 201]).toContain(sub.status);
    const conf = await req(
      'POST',
      `/bookings/${booking.body.id}/confirm-receipt`,
      owner.token,
      {},
    );
    expect([200, 201]).toContain(conf.status);
    expect(conf.body.status).toBe('confirmed');
    const db = await dbClient();
    try {
      await db.query('BEGIN');
      await db.query('SELECT id FROM bookings WHERE id = $1 FOR UPDATE', [
        booking.body.id,
      ]);
      // Cancel arrives first (its claim queues on the row lock),
      // complete second (reads 'confirmed', its write queues behind).
      const cancelP = req(
        'POST',
        `/bookings/${booking.body.id}/cancel`,
        cust.token,
        { reason: 'سباق إكمال' },
      );
      await new Promise((r) => setTimeout(r, 2000));
      const completeP = req(
        'POST',
        `/bookings/${booking.body.id}/complete`,
        owner.token,
        {},
      );
      await new Promise((r) => setTimeout(r, 2000));
      await db.query('COMMIT');
      const [cancel, complete] = await Promise.all([cancelP, completeP]);
      const wins = [cancel, complete].filter((r) =>
        [200, 201].includes(r.status),
      );
      expect(wins).toHaveLength(1);
      const after = await req(
        'GET',
        `/bookings/${booking.body.id}`,
        cust.token,
      );
      expect(after.body.status).toBe(
        [200, 201].includes(cancel.status) ? 'cancelled' : 'completed',
      );
    } finally {
      await db.query('ROLLBACK').catch(() => undefined);
      await db.end();
    }
  });
});
