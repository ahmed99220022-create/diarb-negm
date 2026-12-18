// A2 reverify (Hassan, 2026-12-17) on test/a2-0506-fix-20261217:
// negative ads, revenue-ledger exactly-once (incomplete approval /
// duplicate approval / repeated read / concurrency), read+export
// create NO ledger entry, filters API == DB == display == export.
// Real HTTP against $API_BASE + direct DB via $A2_DB_URL.
import { Client } from 'pg';
// pg ships no types and @types/pg is not installed: the slice of
// the client these suites use, typed explicitly.
interface PgClient {
  connect(): Promise<void>;
  query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  end(): Promise<void>;
}
const PgClientCtor = Client as unknown as new (config: {
  connectionString?: string;
}) => PgClient;

jest.setTimeout(180000);
// Typed view of the JSON bodies this suite reads over HTTP: each
// field it touches, in the shape it is used as. The index
// signature keeps untouched fields as plain JSON values.
interface ApiRow {
  [key: string]:
    string | number | boolean | null | ApiRow | ApiRow[] | string[];
  adRevenue: number;
  ads: ApiRow[];
  all: string;
  amount: number;
  arrayBuffer: string;
  body: string;
  c: number;
  code: string;
  connect: string;
  count: number;
  csv: string;
  end: string;
  id: string;
  items: ApiRow[];
  kind: string;
  lines: ApiRow[];
  over: string;
  owner: ApiRow;
  packages: ApiRow[];
  price: number;
  query: string;
  revenuePaidTotal: number;
  round: string;
  rows: ApiRow[];
  s: number;
  setTimeout: string;
  slug: string;
  status: string;
  token: string;
  total: number;
  totals: ApiRow;
  truncated: boolean;
  txt: string;
  xlsx: string;
}
function rowsOf(body: ApiRow): ApiRow[] {
  return body as unknown as ApiRow[];
}
const BASE = process.env.API_BASE || 'http://localhost:3000';

async function req(
  method: string,
  p: string,
  token?: string,
  payload?: unknown,
) {
  const res = await fetch(BASE + p, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
  });
  const txt = await res.text();
  let body: ApiRow;
  try {
    body = JSON.parse(txt) as ApiRow;
  } catch {
    body = txt as unknown as ApiRow;
  }
  return { status: res.status, body, txt };
}
let seq = 0;
async function freshUser() {
  const phone = `010${String(Date.now()).slice(-7)}${seq++ % 10}`;
  const reg = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'مستخدم إعادة تحقق اختبار عام',
  });
  expect(reg.status).toBe(201);
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: reg.body.code,
  });
  expect([200, 201]).toContain(v.status);
  return { id: reg.body.id, phone, token: v.body.token };
}

describe('A2 reverify ads/ledger/filters', () => {
  let admin = '';
  let restCat: ApiRow;
  let db: PgClient;
  const ledgerCount = async (adId?: string) => {
    const r = adId
      ? await db.query<{ c: number; s: number }>(
          'SELECT count(*)::int c, coalesce(sum(amount),0)::float s FROM ad_payments WHERE "adId"=$1',
          [adId],
        )
      : await db.query<{ c: number; s: number }>(
          'SELECT count(*)::int c, coalesce(sum(amount),0)::float s FROM ad_payments',
        );
    return r.rows[0];
  };
  beforeAll(async () => {
    db = new PgClientCtor({ connectionString: process.env.A2_DB_URL });
    await db.connect();
    const login = await req('POST', '/auth/login', undefined, {
      phone: '01000000000',
      password: process.env.OWNER_PASSWORD,
    });
    expect([200, 201]).toContain(login.status);
    admin = login.body.token;
    const cats = await req('GET', '/categories', admin);
    restCat = rowsOf(cats.body).find(
      (c: ApiRow) => c.slug === 'restaurants',
    ) as ApiRow;
    expect(restCat).toBeTruthy();
  });
  afterAll(async () => {
    await db.end();
  });

  async function makeVendor() {
    const owner = await freshUser();
    const cv = await req('POST', '/vendors', owner.token, {
      nameAr: `نشاط إعادة تحقق ${Date.now()}-${seq++}`,
      categoryId: restCat.id,
      city: 'ديرب نجم',
      area: 'ديرب نجم',
      lat: 30.75,
      lng: 31.45,
    });
    expect([200, 201]).toContain(cv.status);
    const ap = await req('POST', `/vendors/${cv.body.id}/approve`, admin, {
      ownerId: owner.id,
      amountMonthly: 0,
      categoryId: restCat.id,
    });
    expect([200, 201]).toContain(ap.status);
    await req(
      'POST',
      `/subscriptions/vendor/${cv.body.id}/grant-trial`,
      admin,
      { days: 30 },
    );
    return { id: cv.body.id, owner };
  }
  async function makeAd(
    v: { id: string; owner: { id: string; phone: string; token: string } },
    over: Record<string, unknown> = {},
  ) {
    const pkgs = await req('GET', '/ads/packages', admin);
    const price = Number(pkgs.body.packages[0].price);
    const ad = await req('POST', '/ads', v.owner.token, {
      vendorId: v.id,
      package: 'monthly',
      titleAr: `إعلان إعادة تحقق ${Date.now()}-${seq++}`,
      price,
      paidAmount: price,
      receiptNumber: `A2RV-${Date.now()}-${seq++}`,
      paymentMethod: 'instapay',
      ...over,
    });
    return { ad, price };
  }
  const serves = async (adId: string) => {
    const r = await req('GET', '/ads/active?limit=500', admin);
    const arr = Array.isArray(r.body) ? r.body : (r.body.ads ?? []);
    return arr.some((a: ApiRow) => a.id === adId);
  };

  it('negative ads: underpaid/unpaid/no-receipt approval rejected, no serve, no ledger', async () => {
    const v = await makeVendor();
    for (const over of [
      { paidAmount: 1 },
      { paidAmount: 0 },
      { receiptNumber: '' },
      { paidAmount: null },
    ]) {
      const { ad } = await makeAd(v, over);
      if (![200, 201].includes(ad.status)) continue; // creation itself rejected = also safe
      const ap = await req('POST', `/ads/${ad.body.id}/review`, admin, {
        status: 'approved',
      });
      expect(ap.status).toBeGreaterThanOrEqual(400);
      expect(await serves(ad.body.id)).toBe(false);
      expect((await ledgerCount(ad.body.id)).c).toBe(0);
      const bump = await req(
        'POST',
        `/ads/${ad.body.id}/impression`,
        undefined,
        {},
      );
      expect(bump.status).toBeGreaterThanOrEqual(400);
    }
    // stranger cannot review; garbage status rejected; unknown id 404 not 500
    const { ad } = await makeAd(v);
    const stranger = await freshUser();
    expect(
      (
        await req('POST', `/ads/${ad.body.id}/review`, stranger.token, {
          status: 'approved',
        })
      ).status,
    ).toBeGreaterThanOrEqual(400);
    expect(
      (
        await req('POST', `/ads/${ad.body.id}/review`, admin, {
          status: 'whatever',
        })
      ).status,
    ).toBeGreaterThanOrEqual(400);
    expect(
      (
        await req('POST', '/ads/not-a-uuid/review', admin, {
          status: 'approved',
        })
      ).status,
    ).toBe(404);
    expect((await ledgerCount(ad.body.id)).c).toBe(0);
  });

  it('ledger exactly-once: duplicate + concurrent approval = one entry; repeated read/export create none', async () => {
    const v = await makeVendor();
    const { ad, price } = await makeAd(v);
    expect([200, 201]).toContain(ad.status);
    const id = ad.body.id;
    // concurrent approvals
    const rs = await Promise.all(
      [0, 1, 2, 3].map(() =>
        req('POST', `/ads/${id}/review`, admin, { status: 'approved' }),
      ),
    );
    expect(rs.some((r) => [200, 201].includes(r.status))).toBe(true);
    let lc = await ledgerCount(id);
    expect(lc.c).toBe(1);
    expect(lc.s).toBeCloseTo(price, 2);
    // duplicate approval after
    await req('POST', `/ads/${id}/review`, admin, { status: 'approved' });
    lc = await ledgerCount(id);
    expect(lc.c).toBe(1);
    // repeated reads + exports (concurrent) create/delete nothing
    const before = await ledgerCount();
    await Promise.all([
      ...[0, 1, 2].map(() => req('GET', '/ads/report', admin)),
      ...[0, 1].map(() => req('GET', '/finance/report', admin)),
      req('GET', '/finance/ledger', admin),
      req('GET', '/finance/export/report.csv', admin),
      req('GET', '/finance/export/ledger.csv', admin),
      fetch(BASE + '/finance/export/report.xlsx', {
        headers: { Authorization: `Bearer ${admin}` },
      }).then((r) => r.arrayBuffer()),
    ]);
    const after = await ledgerCount();
    expect(after.c).toBe(before.c);
    expect(after.s).toBeCloseTo(before.s, 2);
    // report revenue includes exactly this one entry once
    const rep = await req('GET', '/ads/report', admin);
    const dbLive = await db.query<{ s: number }>(
      `SELECT coalesce(sum(p.amount),0)::float s FROM ad_payments p
       JOIN ad_campaigns a ON a.id::text=p."adId" WHERE a.status IN ('approved','stopped')`,
    );
    expect(Number(rep.body.revenuePaidTotal)).toBeCloseTo(dbLive.rows[0].s, 2);
  });

  it('read creates no entry even for legacy approved+verified ad missing ledger row', async () => {
    const v = await makeVendor();
    const { ad, price } = await makeAd(v);
    const id = ad.body.id;
    await req('POST', `/ads/${id}/review`, admin, { status: 'approved' });
    expect((await ledgerCount(id)).c).toBe(1);
    // simulate legacy: remove ledger row directly, then read repeatedly
    await db.query('DELETE FROM ad_payments WHERE "adId"=$1', [id]);
    const before = await ledgerCount();
    for (let i = 0; i < 3; i++) await req('GET', '/ads/report', admin);
    await req('GET', '/finance/report', admin);
    await req('GET', '/finance/export/report.csv', admin);
    expect((await ledgerCount(id)).c).toBe(0);
    expect((await ledgerCount()).c).toBe(before.c);
    expect(price).toBeGreaterThan(0);
  });

  it('filters API == DB == display == export (vendorId/ownerId/category, match and no-match)', async () => {
    const v = await makeVendor();
    const { ad, price } = await makeAd(v);
    await req('POST', `/ads/${ad.body.id}/review`, admin, {
      status: 'approved',
    });
    const r2 = (x: number) => Math.round(Number(x) * 100) / 100;
    for (const f of [
      `?vendorId=${v.id}`,
      `?ownerId=${v.owner.id}`,
      '?category=restaurants',
      `?category=${restCat.id}`,
      '?vendorId=00000000-0000-0000-0000-000000000001',
      '?category=no-such-a2rv',
    ]) {
      const rep = await req('GET', '/finance/report' + f, admin);
      expect(rep.status).toBe(200);
      expect(rep.body.totals.count).toBe(rep.body.lines.length);
      const csv = await req('GET', '/finance/export/report.csv' + f, admin);
      const grab = (label: string) => {
        const m = String(csv.txt).match(new RegExp(label + ',([0-9.\\-]+)'));
        return m ? Number(m[1]) : null;
      };
      expect(grab('عدد السطور')).toBe(rep.body.totals.count);
      expect(grab('إعلانات')).toBe(r2(rep.body.totals.adRevenue));
      const led = await req('GET', '/finance/ledger' + f, admin);
      const adSum = r2(
        (led.body.items ?? [])
          .filter((i: ApiRow) => i.kind === 'ad')
          .reduce((a: number, i: ApiRow) => a + Number(i.amount), 0),
      );
      if (!led.body.truncated)
        expect(adSum).toBe(r2(rep.body.totals.adRevenue));
      if (f.includes(v.id) || f.includes(v.owner.id)) {
        expect(r2(rep.body.totals.adRevenue)).toBe(r2(price));
        const dbSum = await db.query<{ s: number }>(
          'SELECT coalesce(sum(amount),0)::float s FROM ad_payments WHERE "vendorId"=$1',
          [v.id],
        );
        expect(r2(rep.body.totals.adRevenue)).toBe(r2(dbSum.rows[0].s));
      }
      if (f.includes('00000000') || f.includes('no-such')) {
        expect(rep.body.totals.count).toBe(0);
        expect(r2(rep.body.totals.adRevenue)).toBe(0);
        expect(led.body.total).toBe(0);
      }
    }
  });
});
