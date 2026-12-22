// Audit finance-deep (Team H) — confirmed defects, fixed:
//  H1) PATCH /orders/:id/status moved a DELIVERED order to
//      cancelled/new: a collected COD sale (cash + commission)
//      vanished from every report with no refund request
//      (doCancelOrder already blocked delivered; PATCH bypassed it).
//      Same family: cancelling a COMPLETED booking erased its sale
//      with a 0 refund. Delivered/completed are terminal now (owner
//      correction only via explicit force, audited).
//  H2) Receipt-reference dedup folded only Arabic-Indic digits:
//      the same reference re-typed in Extended Arabic-Indic
//      (۱۲۳…) or fullwidth (１２３…) was accepted again on a second
//      order. All Unicode digit scripts + format chars fold now.
//  H3) Delivery-company payment + employee-commission mark-paid
//      were check-then-act: concurrent identical calls recorded
//      2× the due / 2 paid-period rows. Advisory-lock serialised.
// Real HTTP against $API_BASE on a FRESH seed (SEED=true);
// OWNER_PASSWORD + SEED_DEFAULT_PASSWORD env.
import { Client } from 'pg';
// pg ships no types here; typed view of the client surface used.
type DbClient = {
  connect(): Promise<void>;
  end(): Promise<void>;
  query(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: unknown[]; rowCount: number | null }>;
};
const PgClient = Client as new (config: {
  connectionString?: string;
}) => DbClient;

import { lettersOnlyName } from './letters-name';
// Typed view of the JSON bodies this suite reads over HTTP: each
// field it touches, in the shape it is used as. The index
// signature keeps untouched fields as plain JSON values.
interface ApiRow {
  [key: string]:
    string | number | boolean | null | ApiRow | ApiRow[] | string[];
  all: string;
  body: string;
  employee: ApiRow;
  id: string;
  isAvailable: boolean;
  nameAr: string;
  price: number;
  setTimeout: string;
  status: string;
  subscription: ApiRow;
  token: string;
  total: number;
  totalDue: number;
  totalPaid: number;
  totalPrice: number;
}
const BASE = process.env.API_BASE || 'http://localhost:3000';

// Dyn25 spec-debt (P0-3): completing a FUTURE booking is refused
// (it freed the slot for resale), so the completed-booking leg seeds
// the appointment as already started in the throwaway DB.
async function dbExec(sql: string, params: unknown[] = []) {
  const url = process.env.E2E_DB_URL || process.env.A2_DB_URL;
  if (!url) throw new Error('E2E_DB_URL/A2_DB_URL required for DB seeding');
  const client = new PgClient({ connectionString: url });
  await client.connect();
  try {
    await client.query(sql, params);
  } finally {
    await client.end();
  }
}
jest.setTimeout(90000);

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

async function loginAs(phone: string, pw?: string): Promise<string> {
  const password = pw ?? process.env.SEED_DEFAULT_PASSWORD;
  if (!password) throw new Error('SEED_DEFAULT_PASSWORD env var is required');
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password,
  });
  expect([200, 201]).toContain(status);
  return body.token;
}

describe('audit-finance-deep (terminal states / receipt unicode / payment races)', () => {
  let owner: string;
  let customer: string;
  let chef: string; // مطعم الشيف owner 01000000001
  let fieldOwner: string;
  let chefVendor: ApiRow;
  let product: ApiRow;
  let field: ApiRow;
  const stamp = Date.now().toString(36);

  beforeAll(async () => {
    if (!process.env.OWNER_PASSWORD)
      throw new Error('OWNER_PASSWORD env var is required');
    owner = await loginAs('01000000000', process.env.OWNER_PASSWORD);
    customer = await loginAs('01000000003');
    chef = await loginAs('01000000001');
    fieldOwner = await loginAs('01000000006');
    const vendors = await req(
      'GET',
      '/vendors?q=' + encodeURIComponent('مطعم الشيف'),
      customer,
    );
    chefVendor =
      (vendors.body as unknown as ApiRow[]).find(
        (v) => v.nameAr === 'مطعم الشيف — ديرب نجم',
      ) ?? (vendors.body as unknown as ApiRow[])[0];
    expect(chefVendor?.id).toBeTruthy();
    const products = await req(
      'GET',
      `/vendors/${chefVendor.id}/products`,
      customer,
    );
    product = (products.body as unknown as ApiRow[]).find(
      (p) => Number(p.price) > 0 && p.isAvailable !== false,
    ) as ApiRow;
    expect(product?.id).toBeTruthy();
    const resources = await req('GET', '/resources?type=field', customer);
    field = (resources.body as unknown as ApiRow[]).find(
      (x) => x.nameAr === 'ملعب أكاديمية المستقبل',
    ) as ApiRow;
    expect(field?.id).toBeTruthy();
  });

  async function codOrder(key: string) {
    const r = await req('POST', '/orders', customer, {
      vendorId: chefVendor.id,
      items: [{ productId: product.id, quantity: 1 }],
      paymentMethod: 'cash_on_delivery',
      deliveryType: 'pickup',
      idempotencyKey: `findeep-${stamp}-${key}`,
    });
    expect([200, 201]).toContain(r.status);
    return r.body;
  }

  it('H1: a delivered order is terminal for the vendor (no cancel/new erasure)', async () => {
    const o = await codOrder('delivered');
    for (const st of ['confirmed', 'preparing', 'delivered']) {
      const r = await req('PATCH', `/orders/${o.id}/status`, chef, {
        status: st,
      });
      expect([200, 201]).toContain(r.status);
      expect(r.body.status).toBe(st);
    }
    for (const st of ['cancelled', 'new', 'preparing']) {
      const r = await req('PATCH', `/orders/${o.id}/status`, chef, {
        status: st,
        reason: 'probe',
      });
      expect(r.status).toBe(400);
    }
    const read = await req('GET', `/orders/${o.id}`, customer);
    expect(read.body.status).toBe('delivered');
    // Owner correction needs the explicit audited force.
    const noForce = await req('PATCH', `/orders/${o.id}/status`, owner, {
      status: 'preparing',
    });
    expect(noForce.status).toBe(400);
    const forced = await req('PATCH', `/orders/${o.id}/status`, owner, {
      status: 'preparing',
      force: true,
    });
    expect([200, 201]).toContain(forced.status);
    expect(forced.body.status).toBe('preparing');
  });

  it('H1: a completed booking cannot be cancelled', async () => {
    const created = await req('POST', '/bookings', customer, {
      resourceId: field.id,
      paymentMethod: 'instapay',
      // Run-unique future slot inside the 365-day horizon.
      date: new Date(Date.now() + (30 + (Date.now() % 200)) * 86400000)
        .toISOString()
        .slice(0, 10),
      startTime: '18:00',
      hoursCount: 1,
    });
    expect([200, 201]).toContain(created.status);
    const total = Number(created.body.totalPrice);
    expect(total).toBeGreaterThan(0);
    const receipt = await req(
      'POST',
      `/bookings/${created.body.id}/receipt`,
      customer,
      {
        method: 'instapay',
        receiptNumber: `FINDEEP-BK-${stamp}`,
        amount: total,
      },
    );
    expect([200, 201]).toContain(receipt.status);
    const conf = await req(
      'POST',
      `/bookings/${created.body.id}/confirm-receipt`,
      fieldOwner,
      {},
    );
    expect([200, 201]).toContain(conf.status);
    // P0-3 pin: the appointment has not started — early completion
    // (which would free the slot for resale) is refused.
    const early = await req(
      'POST',
      `/bookings/${created.body.id}/complete`,
      fieldOwner,
      {},
    );
    expect(early.status).toBe(400);
    // Seed the appointment as started (yesterday), then complete.
    await dbExec(
      `UPDATE bookings SET date = (CURRENT_DATE - interval '1 day')::date
        WHERE id = $1`,
      [created.body.id],
    );
    const done = await req(
      'POST',
      `/bookings/${created.body.id}/complete`,
      fieldOwner,
      {},
    );
    expect([200, 201]).toContain(done.status);
    expect(done.body.status).toBe('completed');
    const cancel = await req(
      'POST',
      `/bookings/${created.body.id}/cancel`,
      fieldOwner,
      { reason: 'probe' },
    );
    expect(cancel.status).toBe(400);
    const read = await req('GET', `/bookings/${created.body.id}`, customer);
    expect(read.body.status).toBe('completed');
  });

  it('H2: the same receipt reference in another digit script is a duplicate', async () => {
    // Chef seed carries vodafone_cash wallet details.
    const mk = async (key: string) => {
      const r = await req('POST', '/orders', customer, {
        vendorId: chefVendor.id,
        items: [{ productId: product.id, quantity: 1 }],
        paymentMethod: 'vodafone_cash',
        deliveryType: 'pickup',
        idempotencyKey: `findeep-${stamp}-${key}`,
      });
      expect([200, 201]).toContain(r.status);
      return r.body;
    };
    const ref = `9${String(Date.now()).slice(-8)}`;
    const persian = ref.replace(/\d/g, (d) => '۰۱۲۳۴۵۶۷۸۹'[Number(d)]);
    const fullwidth = ref.replace(
      /\d/g,
      (d) => '０１２３４５６７８９'[Number(d)],
    );
    const o1 = await mk('uni1');
    const r1 = await req('POST', `/orders/${o1.id}/receipt`, customer, {
      method: 'vodafone_cash',
      receiptNumber: ref,
      amount: Number(o1.total),
    });
    expect([200, 201]).toContain(r1.status);
    for (const [key, variant] of [
      ['uni2', persian],
      ['uni3', fullwidth],
    ] as const) {
      const o = await mk(key);
      const r = await req('POST', `/orders/${o.id}/receipt`, customer, {
        method: 'vodafone_cash',
        receiptNumber: variant,
        amount: Number(o.total),
      });
      expect(r.status).toBe(409);
    }
  });

  it('H3: concurrent delivery-company payments record the due once', async () => {
    const co = await req('POST', '/admin/delivery-companies', owner, {
      name: lettersOnlyName(`شركة تدقيق ${stamp}`),
      revenueModel: 'subscription',
      subscriptionAmountMonthly: 100,
      commissionPercent: 0,
    });
    expect([200, 201]).toContain(co.status);
    const month = new Date().toISOString().slice(0, 7) + '-01';
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        req('POST', `/admin/delivery-companies/${co.body.id}/payments`, owner, {
          kind: 'subscription',
          amount: 100,
          method: 'cash',
          periodStart: month,
        }),
      ),
    );
    expect(results.filter((r) => [200, 201].includes(r.status))).toHaveLength(
      1,
    );
    const billing = await req(
      'GET',
      `/admin/delivery-companies/${co.body.id}/billing`,
      owner,
    );
    expect(Number(billing.body.subscription.totalPaid)).toBe(100);
    expect(Number(billing.body.subscription.totalDue)).toBe(0);
  });

  it('H3: concurrent employee-commission mark-paid writes one period row', async () => {
    const phone = `010${String(Date.now()).slice(-8, -1)}7`;
    const emp = await req('POST', '/admin/employees/with-user', owner, {
      phone,
      fullName: lettersOnlyName(`موظف تدقيق ${stamp}`),
      jobTitle: 'موظف مبيعات',
    });
    expect([200, 201]).toContain(emp.status);
    const employeeId = emp.body.employee.id;
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        req(
          'POST',
          `/admin/employee-commissions/${employeeId}/mark-paid`,
          owner,
          {
            from: '2026-11-01',
            to: '2026-11-30',
          },
        ),
      ),
    );
    expect(results.filter((r) => [200, 201].includes(r.status))).toHaveLength(
      1,
    );
    expect(results.filter((r) => r.status === 409)).toHaveLength(7);
  });
});
