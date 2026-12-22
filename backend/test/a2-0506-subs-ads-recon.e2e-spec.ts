// A2-05/A2-06 (2026-12-17) — subscriptions/ads state matrix +
// counters/reports/ledger reconciliation, executable over HTTP.
// A2-05: no paid activation without confirmed conditions (receipt
// pending/rejected/underpaid never pays; banned ad never re-approves;
// approved paid ad serves only with verified payment in period).
// A2-06: same filters => same records; headline == detail == export;
// vendorId/ownerId/category filters actually narrow (they used to be
// echoed but ignored in /finance/report + /finance/ledger).

/**
 * Shape of the JSON objects this suite reads from the API: every field
 * the suite touches, typed as the suite uses it. List endpoints return
 * ApiBody[] (cast at the call site); nested objects reuse this shape.
 */
interface ApiBody {
  [key: string]: unknown;
  ad: number;
  adRevenue: number;
  ads: ApiBody[];
  amount: number;
  byVendor: ApiBody[];
  code: string;
  commission: number;
  commissionSettled: number;
  count: number;
  graceUntil: string;
  id: string;
  items: ApiBody[];
  kind: string;
  length: number;
  lines: ApiBody[];
  owedAmount: number;
  owner: ApiBody;
  packages: ApiBody[];
  paid: number;
  paymentStatus: string;
  powersOn: boolean;
  price: number;
  revenuePaidTotal: number;
  slug: string;
  status: string;
  subscription: ApiBody | number;
  token: string;
  total: number;
  totalPaidLifetime: number;
  totals: ApiBody;
  truncated: boolean;
}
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
  const txt = await res.text();
  let body: ApiBody;
  try {
    body = JSON.parse(txt) as ApiBody;
  } catch {
    body = txt as unknown as ApiBody;
  }
  return { status: res.status, body, txt };
}
let seq = 0;
async function freshUser() {
  const phone = `010${String(Date.now()).slice(-8, -1)}${seq++ % 10}`;
  const reg = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'مستخدم مصفوفة اختبار عام',
  });
  expect(reg.status).toBe(201);
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: reg.body.code,
  });
  expect([200, 201]).toContain(v.status);
  return { id: reg.body.id, phone, token: v.body.token };
}

describe('A2-05/A2-06 subs+ads matrix and reconciliation', () => {
  let admin = '';
  let restCat: ApiBody;
  beforeAll(async () => {
    const login = await req('POST', '/auth/login', undefined, {
      phone: '01000000000',
      password: process.env.OWNER_PASSWORD,
    });
    expect([200, 201]).toContain(login.status);
    admin = login.body.token;
    const cats = await req('GET', '/categories', admin);
    restCat = (cats.body as unknown as ApiBody[]).find(
      (c: ApiBody) => c.slug === 'restaurants',
    )!;
    expect(restCat).toBeTruthy();
  });

  async function makeVendor(amountMonthly = 300) {
    const owner = await freshUser();
    const cv = await req('POST', '/vendors', owner.token, {
      nameAr: `نشاط مصفوفة ${Date.now()}-${seq++}`,
      categoryId: restCat.id,
      city: 'ديرب نجم',
      area: 'ديرب نجم',
      lat: 30.75,
      lng: 31.45,
    });
    expect([200, 201]).toContain(cv.status);
    const ap = await req('POST', `/vendors/${cv.body.id}/approve`, admin, {
      ownerId: owner.id,
      amountMonthly,
      categoryId: restCat.id,
    });
    expect([200, 201]).toContain(ap.status);
    return { id: cv.body.id, owner };
  }

  // Dyn25 spec-debt (P1-5): no subscription accrual before the FIRST
  // activation completes (agree + first confirmed payment), so a
  // genuinely overdue vendor is seeded by completing activation via
  // the real receipt flow, then ageing the subscription/payment/
  // terms rows two months in the throwaway DB: month -2 paid,
  // months -1 and current owed.
  async function ageSubscriptionTwoMonths(vendorId: string) {
    const url = process.env.E2E_DB_URL || process.env.A2_DB_URL;
    if (!url) throw new Error('E2E_DB_URL/A2_DB_URL required for DB seeding');
    const client = new PgClient({ connectionString: url });
    await client.connect();
    try {
      await client.query(
        `UPDATE subscriptions
            SET "startsAt" = (date_trunc('month', CURRENT_DATE) - interval '2 months')::date,
                "endsAt" = (date_trunc('month', CURRENT_DATE) - interval '1 month')::date,
                "paidAt" = now() - interval '2 months'
          WHERE "vendorId" = $1`,
        [vendorId],
      );
      await client.query(
        `UPDATE subscription_payments
            SET "paidAt" = now() - interval '2 months',
                "periodStart" = (date_trunc('month', CURRENT_DATE) - interval '2 months')::date,
                "periodEnd" = (date_trunc('month', CURRENT_DATE) - interval '1 month')::date
          WHERE "vendorId" = $1 AND kind = 'subscription'`,
        [vendorId],
      );
      await client.query(
        `UPDATE vendor_terms_history
            SET "validFrom" = now() - interval '2 months'
          WHERE "vendorId" = $1`,
        [vendorId],
      );
    } finally {
      await client.end();
    }
  }

  /** Agree + first confirmed receipt = completed activation (P1-5). */
  async function activateVendor(
    v: { id: string; owner: { token: string } },
    amount: number,
  ) {
    const agree = await req(
      'POST',
      `/subscriptions/vendor/${v.id}/agree-terms`,
      v.owner.token,
      {},
    );
    expect([200, 201]).toContain(agree.status);
    const rc = await req(
      'POST',
      `/subscriptions/vendor/${v.id}/submit-receipt`,
      v.owner.token,
      {
        method: 'instapay',
        receiptNumber: `A20506-ACT-${Date.now()}-${seq++}`,
        amount,
      },
    );
    expect([200, 201]).toContain(rc.status);
    const conf = await req(
      'POST',
      `/subscriptions/receipts/${rc.body.id}/confirm`,
      admin,
      { reason: 'تفعيل أول' },
    );
    expect([200, 201]).toContain(conf.status);
  }

  it('A2-05 subscription receipt lifecycle: pending/rejected/underpaid never pay; confirmed pays once', async () => {
    const v = await makeVendor(300);
    await req(
      'POST',
      `/subscriptions/vendor/${v.id}/agree-terms`,
      v.owner.token,
      {},
    );
    const act0 = await req(
      'GET',
      `/subscriptions/vendor/${v.id}/activation`,
      admin,
    );
    expect(act0.body.powersOn).toBe(false);

    const under = await req(
      'POST',
      `/subscriptions/vendor/${v.id}/submit-receipt`,
      v.owner.token,
      {
        method: 'instapay',
        receiptNumber: `A20506-U-${Date.now()}`,
        amount: 1,
      },
    );
    expect(under.status).toBe(400);

    const rc = await req(
      'POST',
      `/subscriptions/vendor/${v.id}/submit-receipt`,
      v.owner.token,
      {
        method: 'instapay',
        receiptNumber: `A20506-R-${Date.now()}`,
        amount: 300,
      },
    );
    expect([200, 201]).toContain(rc.status);
    const dup = await req(
      'POST',
      `/subscriptions/vendor/${v.id}/submit-receipt`,
      v.owner.token,
      {
        method: 'instapay',
        receiptNumber: `A20506-R2-${Date.now()}`,
        amount: 300,
      },
    );
    expect(dup.status).toBe(409);
    let view = await req('GET', `/subscriptions/vendor/${v.id}`, admin);
    expect(Number(view.body.totalPaidLifetime)).toBe(0);

    const rej = await req(
      'POST',
      `/subscriptions/receipts/${rc.body.id}/reject`,
      admin,
      { reason: 'غير واضح' },
    );
    expect([200, 201]).toContain(rej.status);
    const confRej = await req(
      'POST',
      `/subscriptions/receipts/${rc.body.id}/confirm`,
      admin,
      { reason: 'تأكيد' },
    );
    expect(confRej.status).toBeGreaterThanOrEqual(400);
    view = await req('GET', `/subscriptions/vendor/${v.id}`, admin);
    expect(Number(view.body.totalPaidLifetime)).toBe(0);

    const rc2 = await req(
      'POST',
      `/subscriptions/vendor/${v.id}/submit-receipt`,
      v.owner.token,
      {
        method: 'instapay',
        receiptNumber: `A20506-R3-${Date.now()}`,
        amount: 300,
      },
    );
    expect([200, 201]).toContain(rc2.status);
    const noReason = await req(
      'POST',
      `/subscriptions/receipts/${rc2.body.id}/confirm`,
      admin,
      {},
    );
    expect(noReason.status).toBe(400);
    const conf = await req(
      'POST',
      `/subscriptions/receipts/${rc2.body.id}/confirm`,
      admin,
      { reason: 'وصل التحويل' },
    );
    expect([200, 201]).toContain(conf.status);
    const conf2 = await req(
      'POST',
      `/subscriptions/receipts/${rc2.body.id}/confirm`,
      admin,
      { reason: 'تاني' },
    );
    expect(conf2.status).toBeGreaterThanOrEqual(400);
    view = await req('GET', `/subscriptions/vendor/${v.id}`, admin);
    expect(Number(view.body.totalPaidLifetime)).toBe(300);
    const act = await req(
      'GET',
      `/subscriptions/vendor/${v.id}/activation`,
      admin,
    );
    expect(act.body.powersOn).toBe(true);
  });

  it('A2-05 cancelled subscription is terminal; suspended reactivates only into labelled grace with arrears intact', async () => {
    const v = await makeVendor(300);
    // P1-5: arrears only exist after first activation completes —
    // activate for real, age two months (600 owed), then suspend.
    await activateVendor(v, 300);
    await ageSubscriptionTwoMonths(v.id);
    const owedView = await req('GET', `/subscriptions/vendor/${v.id}`, admin);
    expect(Number(owedView.body.owedAmount)).toBeCloseTo(600, 2);
    await req('POST', `/subscriptions/vendor/${v.id}/suspend`, admin, {});
    const rea = await req(
      'POST',
      `/subscriptions/vendor/${v.id}/reactivate`,
      admin,
      {},
    );
    expect([200, 201]).toContain(rea.status);
    expect((rea.body.subscription as ApiBody).status).toBe('grace');
    expect((rea.body.subscription as ApiBody).graceUntil).toBeTruthy();
    const view = await req('GET', `/subscriptions/vendor/${v.id}`, admin);
    expect(Number(view.body.totalPaidLifetime)).toBe(300);
    // Arrears survive suspend+reactivate-into-grace untouched.
    expect(Number(view.body.owedAmount)).toBeCloseTo(600, 2);

    const v2 = await makeVendor(300);
    await req(
      'POST',
      `/subscriptions/vendor/${v2.id}/agree-terms`,
      v2.owner.token,
      {},
    );
    await req('POST', `/subscriptions/vendor/${v2.id}/cancel`, admin, {});
    const rea2 = await req(
      'POST',
      `/subscriptions/vendor/${v2.id}/reactivate`,
      admin,
      {},
    );
    expect(rea2.status).toBe(409);
    const view2 = await req('GET', `/subscriptions/vendor/${v2.id}`, admin);
    const subId = (view2.body.subscription as ApiBody)?.id ?? view2.body.id;
    const mcp = await req(
      'POST',
      `/subscriptions/${subId}/mark-cash-paid`,
      admin,
      { months: 1, method: 'cash' },
    );
    expect(mcp.status).toBeGreaterThanOrEqual(400);
  });

  it('A2-05 paid ad: pending does not serve, approved+verified serves, banned never re-approves, ledger follows', async () => {
    const v = await makeVendor(0);
    await req('POST', `/subscriptions/vendor/${v.id}/grant-trial`, admin, {
      days: 30,
    });
    const pkgs = await req('GET', '/ads/packages', admin);
    const price = Number(pkgs.body.packages[0].price);
    const ad = await req('POST', '/ads', v.owner.token, {
      vendorId: v.id,
      package: 'monthly',
      titleAr: `إعلان مصفوفة ${Date.now()}`,
      price,
      paidAmount: price,
      receiptNumber: `A20506-AD-${Date.now()}`,
      paymentMethod: 'instapay',
    });
    expect([200, 201]).toContain(ad.status);
    const adId = ad.body.id;
    const serves = async () => {
      const r = await req('GET', '/ads/active?limit=500', admin);
      const arr = Array.isArray(r.body)
        ? (r.body as unknown as ApiBody[])
        : (r.body.ads ?? []);
      return arr.some((a: ApiBody) => a.id === adId);
    };
    expect(await serves()).toBe(false);
    const bumpPending = await req(
      'POST',
      `/ads/${adId}/impression`,
      undefined,
      {},
    );
    expect(bumpPending.status).toBeGreaterThanOrEqual(400);

    const before = await req('GET', '/ads/report', admin);
    const ap = await req('POST', `/ads/${adId}/review`, admin, {
      status: 'approved',
    });
    expect([200, 201]).toContain(ap.status);
    expect(ap.body.paymentStatus).toBe('verified');
    expect(await serves()).toBe(true);
    const after = await req('GET', '/ads/report', admin);
    expect(Number(after.body.revenuePaidTotal)).toBeCloseTo(
      Number(before.body.revenuePaidTotal) + price,
      2,
    );

    const ban = await req('POST', `/ads/${adId}/review`, admin, {
      status: 'banned',
    });
    expect([200, 201]).toContain(ban.status);
    expect(await serves()).toBe(false);
    const reAp = await req('POST', `/ads/${adId}/review`, admin, {
      status: 'approved',
    });
    expect(reAp.status).toBeGreaterThanOrEqual(400);
    expect(await serves()).toBe(false);
    const afterBan = await req('GET', '/ads/report', admin);
    expect(Number(afterBan.body.revenuePaidTotal)).toBeCloseTo(
      Number(before.body.revenuePaidTotal),
      2,
    );
  });

  it('A2-06 finance report/ledger/export: headline == detail == CSV under filters incl. vendorId/ownerId/category', async () => {
    const r2 = (x: number) => Math.round(Number(x) * 100) / 100;
    const filterSets = [
      '',
      '?from=2026-01-01&to=2026-01-31',
      '?vendorId=00000000-0000-0000-0000-000000000001',
      '?ownerId=00000000-0000-0000-0000-000000000001',
      '?category=no-such-section-a20506',
      '?vendorName=' + encodeURIComponent('لا-يوجد-ابدا-a20506'),
    ];
    for (const f of filterSets) {
      const rep = await req('GET', '/finance/report' + f, admin);
      expect(rep.status).toBe(200);
      expect(rep.body.totals.count).toBe(rep.body.lines.length);
      for (const k of [
        'paid',
        'hold',
        'gross',
        'supplied',
        'refunded',
        'commission',
      ]) {
        expect(r2(rep.body.totals[k] as number)).toBe(
          r2(
            rep.body.lines.reduce(
              (a: number, l: ApiBody) => a + Number(l[k] || 0),
              0,
            ),
          ),
        );
      }
      const byV = rep.body.byVendor ?? [];
      expect(
        r2(
          byV.reduce(
            (a: number, x: ApiBody) => a + Number(x.subscription || 0),
            0,
          ),
        ),
      ).toBe(r2(rep.body.totals.subscription as number));
      expect(
        r2(
          byV.reduce(
            (a: number, x: ApiBody) => a + Number(x.adRevenue || 0),
            0,
          ),
        ),
      ).toBe(r2(rep.body.totals.adRevenue));
      const csv = await req('GET', '/finance/export/report.csv' + f, admin);
      const grab = (label: string) => {
        const m = String(csv.txt).match(new RegExp(label + ',([0-9.\\-]+)'));
        return m ? Number(m[1]) : null;
      };
      expect(grab('عدد السطور')).toBe(rep.body.totals.count);
      expect(grab('مدفوع')).toBe(r2(rep.body.totals.paid));
      expect(grab('اشتراكات')).toBe(r2(rep.body.totals.subscription as number));
      expect(grab('إعلانات')).toBe(r2(rep.body.totals.adRevenue));
      const xlsx = await fetch(BASE + '/finance/export/report.xlsx' + f, {
        headers: { Authorization: `Bearer ${admin}` },
      });
      const buf = Buffer.from(await xlsx.arrayBuffer());
      expect(xlsx.status).toBe(200);
      expect(buf.slice(0, 2).toString()).toBe('PK');
      if (
        f.includes('00000000') ||
        f.includes('no-such') ||
        f.includes(encodeURIComponent('لا-يوجد'))
      ) {
        expect(rep.body.totals.count).toBe(0);
        const led = await req('GET', '/finance/ledger' + f, admin);
        expect(led.body.total).toBe(0);
      }
    }
    // Ledger kinds reconcile with report headline (unfiltered).
    const rep = await req('GET', '/finance/report', admin);
    const led = await req('GET', '/finance/ledger', admin);
    const byKind: Record<string, number> = {};
    for (const i of led.body.items)
      byKind[i.kind] = r2((byKind[i.kind] ?? 0) + Number(i.amount));
    if (!led.body.truncated) {
      expect(byKind.subscription ?? 0).toBe(
        r2(rep.body.totals.subscription as number),
      );
      expect(byKind.commission ?? 0).toBe(
        r2(rep.body.totals.commissionSettled),
      );
      expect(byKind.ad ?? 0).toBe(r2(rep.body.totals.adRevenue));
    }
  });
});
