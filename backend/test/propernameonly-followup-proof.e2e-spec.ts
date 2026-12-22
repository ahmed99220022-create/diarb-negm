// properNameOnly follow-up proof (2026-12-22): real API + real PG
// (run-e2e.sh stack, synthetic seed only) for the compound
// gate/translator fix through catalog + commerce:
//   - vendor/product compound names store a real English twin,
//     never transliteration gibberish (Krym-mrtb)
//   - unknown compound stores NO twin; public read shows the
//     original (nameEn null) and content_translations records
//     failed/incomplete — never a silent fake translation
//   - brand compound keeps the brand verbatim in the twin
//   - commerce order snapshots (item + extras) carry the twin
// Runs only under run-e2e.sh (API_BASE + E2E_DB_URL wired there);
// without them it fails loudly instead of skipping.
import { Client } from 'pg';

type PgClient = {
  connect(): Promise<void>;
  end(): Promise<void>;
  query<T = Record<string, unknown>>(
    text: string,
    params?: unknown[],
  ): Promise<{ rows: T[] }>;
};
const PgClient = Client as unknown as new (config: {
  connectionString: string;
}) => PgClient;

const BASE = process.env.API_BASE || '';
const DB_URL = process.env.E2E_DB_URL || process.env.DATABASE_URL || '';

type Row = Record<string, unknown> & { id?: string; token?: string };

async function req(
  method: string,
  path: string,
  token?: string,
  payload?: unknown,
): Promise<{ status: number; body: Row }> {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
  });
  const body = (await res.json().catch(() => ({}))) as Row;
  return { status: res.status, body };
}

function rowsOf(body: Row): Row[] {
  if (Array.isArray(body)) return body as Row[];
  const inner =
    (body as { data?: unknown; items?: unknown }).data ??
    (body as { items?: unknown }).items;
  return Array.isArray(inner) ? (inner as Row[]) : [];
}

describe('properNameOnly follow-up — API+PG synthetic proof', () => {
  jest.setTimeout(180000);
  let pg: PgClient;
  let vendorId = '';
  let owner: Row = {};
  const productIds: Record<string, string> = {};

  beforeAll(async () => {
    if (!BASE || !DB_URL)
      throw new Error('API_BASE and E2E_DB_URL are required (run-e2e.sh)');
    const u = new URL(DB_URL);
    if (!['127.0.0.1', 'localhost', '::1'].includes(u.hostname))
      throw new Error(`refuses non-local DB host ${u.hostname}`);
    pg = new PgClient({ connectionString: DB_URL });
    await pg.connect();

    const ownerPassword = process.env.OWNER_PASSWORD;
    if (!ownerPassword) throw new Error('OWNER_PASSWORD env var is required');
    const adminLogin = await req('POST', '/auth/login', undefined, {
      phone: '01000000000',
      password: ownerPassword,
    });
    expect([200, 201]).toContain(adminLogin.status);
    const admin = String(adminLogin.body.token);

    const phone = `010${String(Date.now()).slice(-7)}1`;
    const reg = await req('POST', '/auth/register', undefined, {
      phone,
      password: process.env.SEED_DEFAULT_PASSWORD,
      fullName: 'بائع إثبات مركب عام',
    });
    expect(reg.status).toBe(201);
    const verify = await req('POST', '/auth/verify-phone', undefined, {
      phone,
      code: reg.body.code,
    });
    expect([200, 201]).toContain(verify.status);
    owner = { id: reg.body.id, token: verify.body.token };

    const cats = await req('GET', '/categories');
    expect(cats.status).toBe(200);
    const rest = rowsOf(cats.body).find((c) => c.slug === 'restaurants');
    expect(rest).toBeTruthy();

    const vendor = await req('POST', '/vendors', owner.token, {
      nameAr: 'كريم-مرطب',
      categoryId: rest?.id,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(vendor.status);
    vendorId = String(vendor.body.id);
    const approve = await req('POST', `/vendors/${vendorId}/approve`, admin, {
      amountMonthly: 500,
      commissionPercent: 10,
    });
    expect([200, 201]).toContain(approve.status);
    const trial = await req(
      'POST',
      `/subscriptions/vendor/${vendorId}/grant-trial`,
      admin,
      { days: 365 },
    );
    expect([200, 201]).toContain(trial.status);
    const pd = await req(
      'PATCH',
      `/vendors/${vendorId}/payment-details`,
      owner.token,
      {
        paymentDetails: {},
        enabledPaymentMethods: ['cash_on_delivery'],
      },
    );
    expect(pd.status).toBe(200);

    const mk = async (
      key: string,
      nameAr: string,
      extras?: unknown,
    ): Promise<void> => {
      const p = await req(
        'POST',
        `/vendors/${vendorId}/products`,
        owner.token,
        {
          description: 'وصف منتج إثبات',
          nameAr,
          categoryId: rest?.id,
          price: 50,
          stock: 100,
          ...(extras !== undefined ? { extras } : {}),
        },
      );
      expect([200, 201]).toContain(p.status);
      productIds[key] = String(p.body.id);
    };
    await mk('compound', 'كريم-مرطب', [
      { code: 'extra_compound', nameAr: 'كريم_مرطب', price: 5 },
    ]);
    await mk('unknown', 'زعبوطي-فلنكاتي');
    await mk('brand', 'iPhone-cream');
  });

  afterAll(async () => {
    if (pg) await pg.end();
  });

  it('catalog: compound twin stored real, unknown none, brand verbatim', async () => {
    const stored = async (id: string) => {
      const r = await pg.query<{ nameAr: string; nameEn: string | null }>(
        'SELECT "nameAr", "nameEn" FROM products WHERE id = $1',
        [id],
      );
      expect(r.rows).toHaveLength(1);
      return r.rows[0];
    };
    const vendorRow = await pg.query<{
      nameAr: string;
      nameEn: string | null;
    }>('SELECT "nameAr", "nameEn" FROM vendors WHERE id = $1', [vendorId]);
    expect(vendorRow.rows[0]).toEqual({
      nameAr: 'كريم-مرطب',
      nameEn: 'Moisturizing Cream',
    });
    expect(await stored(productIds.compound)).toEqual({
      nameAr: 'كريم-مرطب',
      nameEn: 'Moisturizing Cream',
    });
    const unknown = await stored(productIds.unknown);
    expect(unknown.nameAr).toBe('زعبوطي-فلنكاتي');
    expect(unknown.nameEn ?? '').toBe('');
    const brand = await stored(productIds.brand);
    expect(brand.nameEn).toContain('iPhone');

    const pub = await req('GET', `/products/${productIds.unknown}`);
    expect(pub.status).toBe(200);
    expect(pub.body.nameAr).toBe('زعبوطي-فلنكاتي');
    expect(pub.body.nameEn ?? null).toBeNull();

    const ct = await pg.query<{ status: string; failureReason: string }>(
      `SELECT status, "failureReason" FROM content_translations
        WHERE "entityTable" = 'products' AND "entityId" = $1
          AND field = 'nameEn'`,
      [productIds.unknown],
    );
    expect(ct.rows.length).toBeGreaterThan(0);
    expect(ct.rows[0].status).toBe('failed');
    expect(ct.rows[0].failureReason).toBe(
      'incomplete_translation_unknown_words',
    );
    const ctOk = await pg.query<{ status: string; translatedText: string }>(
      `SELECT status, "translatedText" FROM content_translations
        WHERE "entityTable" = 'products' AND "entityId" = $1
          AND field = 'nameEn'`,
      [productIds.compound],
    );
    expect(ctOk.rows.length).toBeGreaterThan(0);
    expect(ctOk.rows[0].status).toBe('completed');
    expect(ctOk.rows[0].translatedText).toBe('Moisturizing Cream');
  });

  it('commerce: order item + extras snapshots carry the real twin', async () => {
    const phone = `010${String(Date.now()).slice(-7)}2`;
    const reg = await req('POST', '/auth/register', undefined, {
      phone,
      password: process.env.SEED_DEFAULT_PASSWORD,
      fullName: 'عميل إثبات مركب عام',
    });
    expect(reg.status).toBe(201);
    const verify = await req('POST', '/auth/verify-phone', undefined, {
      phone,
      code: reg.body.code,
    });
    expect([200, 201]).toContain(verify.status);
    const order = await req('POST', '/orders', String(verify.body.token), {
      vendorId,
      items: [
        {
          productId: productIds.compound,
          quantity: 1,
          extras: ['extra_compound'],
          extrasTotal: 5,
        },
      ],
      deliveryType: 'delivery',
      paymentMethod: 'cash_on_delivery',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(order.status);
    const items = await pg.query<{
      nameSnapshot: string;
      nameSnapshotEn: string | null;
      extras: Array<{ nameAr: string; nameEn?: string }> | null;
    }>(
      `SELECT "nameSnapshot", "nameSnapshotEn", extras
         FROM order_items WHERE "orderId" = $1`,
      [order.body.id],
    );
    expect(items.rows).toHaveLength(1);
    expect(items.rows[0].nameSnapshot).toBe('كريم-مرطب');
    expect(items.rows[0].nameSnapshotEn).toBe('Moisturizing Cream');
    expect(items.rows[0].extras?.[0]?.nameAr).toBe('كريم_مرطب');
    expect(items.rows[0].extras?.[0]?.nameEn).toBe('Moisturizing Cream');
    expect(JSON.stringify(items.rows)).not.toContain('Krym');
  });
});
