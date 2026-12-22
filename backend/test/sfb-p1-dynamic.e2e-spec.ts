/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call -- pg rows are dynamic synthetic data */
// SFB P1 dynamic proof (2026-12-22): real HTTP API + real Postgres,
// synthetic rows only (seeded demo vendors mutated in a fresh CI DB).
// Roles: guest / customer / vendor-owner / platform owner (admin).
// Covers the unified public gate on compare/searchDrugs/listProducts/
// getProduct/listVendorProducts/favorites, the pending-vendor pin
// oracle, suspended-vendor oracle, phone/owner-name privacy, and the
// banner campaign window before LIMIT with 201 future banners.
import { Client } from 'pg';

const BASE = process.env.API_BASE || 'http://127.0.0.1:3000';
type Row = Record<string, unknown>;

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
const rows = (b: unknown): Row[] =>
  Array.isArray(b)
    ? (b as Row[])
    : Array.isArray((b as Row)?.items)
      ? ((b as Row).items as Row[])
      : [];

let seq = 0;
async function freshUser(
  label: string,
): Promise<{ id: string; token: string }> {
  void label;
  const phone = `011${String(Date.now()).slice(-7)}${seq++ % 10}`;
  const r = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'Sfb22-pass-123',
    fullName: 'R واحد واحد test user عام',
  });
  expect(r.status).toBe(201);
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: r.body.code,
  });
  expect([200, 201]).toContain(v.status);
  return { id: String(r.body.id), token: String(v.body.token) };
}

describe('SFB P1 dynamic (API + PG, synthetic)', () => {
  const pg = new Client({ connectionString: process.env.DATABASE_URL });
  let customer: { id: string; token: string };
  let vendorOwner: { id: string; token: string };
  let adminToken: string;
  // role -> {vendorId, productId}
  const V: Record<string, { vendorId: string; productId: string }> = {};
  const MARK = 'SFB22MARK';
  const OWNER_NAME = 'Sfb22ownername';
  const BIZ_PHONE = '01007776655';
  const OWNER_PHONE_Q = '01129998877';

  beforeAll(async () => {
    await pg.connect();
    customer = await freshUser('customer');
    vendorOwner = await freshUser('vendorowner');
    const adm = await req('POST', '/auth/login', undefined, {
      phone: '01000000000',
      password: process.env.OWNER_PASSWORD,
    });
    expect([200, 201]).toContain(adm.status);
    adminToken = String(adm.body.token);

    // Pick seeded approved vendors that have a product, in an active
    // non-directory category; mutate them into the matrix (fresh DB).
    const picked = await pg.query(
      `SELECT v.id AS vid, p.id AS pid, v."categoryId" AS cat
         FROM vendors v JOIN products p ON p."vendorId" = v.id
         JOIN categories c ON c.id::text = v."categoryId"::text
        WHERE v.status = 'approved' AND c."isActive" IS NOT FALSE
          AND c.slug NOT IN ('government','news','pharmacies')
        ORDER BY v.id, p.id`,
    );
    const seen = new Set<string>();
    const pool: Array<{ vid: string; pid: string; cat: string }> = [];
    for (const r of picked.rows as Array<Record<string, string>>) {
      if (seen.has(r.vid)) continue;
      seen.add(r.vid);
      pool.push({ vid: r.vid, pid: r.pid, cat: r.cat });
    }
    expect(pool.length).toBeGreaterThanOrEqual(9);
    const roles = [
      'control',
      'frozen',
      'paused',
      'feepause',
      'suspended',
      'pending',
      'govprod',
      'disabledprodcat',
      'trial',
    ];
    const gov = await pg.query(
      `SELECT id FROM categories WHERE slug = 'government'`,
    );
    expect(gov.rows.length).toBe(1);
    // A disabled clone category for the product-category leg.
    const dis = await pg.query(
      `INSERT INTO categories (id, slug, "nameAr", "nameEn", "isActive", "createdAt", "updatedAt")
       SELECT gen_random_uuid(), 'sfb22-disabled', 'معطل', 'Disabled', false, now(), now()
       RETURNING id`,
    );
    const disabledCat = String(dis.rows[0].id);
    const todayCairo = new Date().toLocaleDateString('en-CA', {
      timeZone: 'Africa/Cairo',
    });

    for (let i = 0; i < roles.length; i++) {
      const role = roles[i];
      const { vid, pid, cat } = pool[i];
      V[role] = { vendorId: vid, productId: pid };
      await pg.query(
        `UPDATE vendors SET "nameAr" = $2, "nameEn" = $2, phone = $3,
           status = 'approved', "activityFrozen" = false,
           "activationState" = 'active', "trialEndsAt" = NULL,
           "pendingTerms" = NULL
         WHERE id = $1`,
        [vid, `${MARK} ${role}`, BIZ_PHONE],
      );
      await pg.query(
        `UPDATE products SET "nameAr" = $2, "nameEn" = $2,
           "categoryId" = $3, "isAvailable" = true, stock = 5 WHERE id = $1`,
        [pid, `${MARK}prod ${role}`, cat],
      );
    }
    // Control vendor: owned by vendorOwner, owner-name/phone markers.
    await pg.query(`UPDATE vendors SET "ownerId" = $2 WHERE id = $1`, [
      V.control.vendorId,
      vendorOwner.id,
    ]);
    await pg.query(
      `UPDATE users SET "fullName" = $2, phone = $3 WHERE id = $1`,
      [vendorOwner.id, `${OWNER_NAME} واحد اثنين ثلاثه`, OWNER_PHONE_Q],
    );
    await pg.query(`UPDATE vendors SET "activityFrozen" = true WHERE id = $1`, [
      V.frozen.vendorId,
    ]);
    await pg.query(
      `UPDATE vendors SET "activationState" = 'paused_terms' WHERE id = $1`,
      [V.paused.vendorId],
    );
    await pg.query(
      `UPDATE vendors SET "pendingTerms" = $2::jsonb WHERE id = $1`,
      [
        V.feepause.vendorId,
        JSON.stringify({
          kind: 'fee_change',
          amountMonthly: 100,
          commissionPercent: 0,
          effectiveDate: '2020-01-01',
          agreedAt: null,
          paidConfirmedAt: null,
        }),
      ],
    );
    await pg.query(`UPDATE vendors SET status = 'suspended' WHERE id = $1`, [
      V.suspended.vendorId,
    ]);
    await pg.query(
      `UPDATE vendors SET status = 'pending', "ownerId" = $2 WHERE id = $1`,
      [V.pending.vendorId, vendorOwner.id],
    );
    await pg.query(`UPDATE products SET "categoryId" = $2 WHERE id = $1`, [
      V.govprod.productId,
      String(gov.rows[0].id),
    ]);
    await pg.query(`UPDATE products SET "categoryId" = $2 WHERE id = $1`, [
      V.disabledprodcat.productId,
      disabledCat,
    ]);
    await pg.query(
      `UPDATE vendors SET "activationState" = 'trial', "trialEndsAt" = $2 WHERE id = $1`,
      [V.trial.vendorId, todayCairo],
    );
    // Drug search legs: control + frozen move to pharmacies category
    // is NOT done (would break compare matrix); instead two extra
    // pharmacy vendors from the pool tail.
    const pharm = await pg.query(
      `SELECT id FROM categories WHERE slug = 'pharmacies'`,
    );
    expect(pharm.rows.length).toBe(1);
    const pharmCat = String(pharm.rows[0].id);
    for (const [role, frozen] of [
      ['drugcontrol', false],
      ['drugfrozen', true],
    ] as const) {
      const { vid, pid } = pool[roles.length + (frozen ? 1 : 0)];
      V[role] = { vendorId: vid, productId: pid };
      await pg.query(
        `UPDATE vendors SET "nameAr" = $2, status = 'approved',
           "categoryId" = $3, "activityFrozen" = $4,
           "activationState" = 'active', "pendingTerms" = NULL
         WHERE id = $1`,
        [vid, `${MARK} ${role}`, pharmCat, frozen],
      );
      await pg.query(
        `UPDATE products SET "nameAr" = $2, "nameEn" = $2,
           "categoryId" = $3 WHERE id = $1`,
        [pid, `${MARK}drug ${role}`, pharmCat],
      );
    }
  }, 120000);

  afterAll(async () => {
    await pg.end();
  });

  const hiddenRoles = [
    'frozen',
    'paused',
    'feepause',
    'suspended',
    'pending',
    'govprod',
    'disabledprodcat',
  ];

  it('comparePrices (guest): only control + trial-today products', async () => {
    const r = await req(
      'GET',
      `/products/compare?nameAr=${encodeURIComponent(MARK + 'prod')}&limit=100`,
    );
    expect(r.status).toBe(200);
    const ids = rows(r.body).map((x) => String(x.productId));
    expect(ids).toContain(V.control.productId);
    expect(ids).toContain(V.trial.productId);
    for (const role of hiddenRoles)
      expect(ids).not.toContain(V[role].productId);
  });

  it('searchDrugs (guest): frozen pharmacy drug hidden, control shown', async () => {
    const r = await req(
      'GET',
      `/drugs?q=${encodeURIComponent(MARK + 'drug')}&limit=100`,
    );
    expect(r.status).toBe(200);
    const ids = rows(r.body).map((x) => String(x.id));
    expect(ids).toContain(V.drugcontrol.productId);
    expect(ids).not.toContain(V.drugfrozen.productId);
  });

  it('listProducts + getProduct + listVendorProducts (guest/customer) gate', async () => {
    for (const token of [undefined, customer.token]) {
      const list = await req('GET', '/products?limit=100', token);
      expect(list.status).toBe(200);
      const ids = rows(list.body).map((x) => String(x.id));
      for (const role of hiddenRoles)
        expect(ids).not.toContain(V[role].productId);
      for (const role of hiddenRoles) {
        const one = await req('GET', `/products/${V[role].productId}`, token);
        expect(one.status).toBe(404);
        const vp = await req(
          'GET',
          `/vendors/${V[role].vendorId}/products`,
          token,
        );
        const vpIds = rows(vp.body).map((x) => String(x.id));
        expect(vpIds).not.toContain(V[role].productId);
      }
      const ok = await req('GET', `/products/${V.control.productId}`, token);
      expect(ok.status).toBe(200);
    }
    // Vendor owner + platform owner keep panel visibility.
    const own = await req(
      'GET',
      `/products/${V.pending.productId}`,
      vendorOwner.token,
    );
    expect(own.status).toBe(200);
    const adm = await req('GET', `/products/${V.frozen.productId}`, adminToken);
    expect(adm.status).toBe(200);
  });

  it('favorites pin oracle: pending/suspended/frozen/paused = 404 like nonexistent; owner/admin can pin pending', async () => {
    const ghost = await req('POST', '/favorites', customer.token, {
      targetType: 'vendor',
      targetId: '99999999-9999-4999-8999-999999999999',
    });
    expect(ghost.status).toBe(404);
    for (const role of [
      'pending',
      'suspended',
      'frozen',
      'paused',
      'feepause',
    ]) {
      const r = await req('POST', '/favorites', customer.token, {
        targetType: 'vendor',
        targetId: V[role].vendorId,
      });
      expect(r.status).toBe(404);
      expect(String(r.body.message)).toBe(String(ghost.body.message));
    }
    for (const role of hiddenRoles) {
      const r = await req('POST', '/favorites', customer.token, {
        targetType: 'product',
        targetId: V[role].productId,
      });
      expect(r.status).toBe(404);
    }
    const okV = await req('POST', '/favorites', customer.token, {
      targetType: 'vendor',
      targetId: V.control.vendorId,
    });
    expect([200, 201]).toContain(okV.status);
    const okP = await req('POST', '/favorites', customer.token, {
      targetType: 'product',
      targetId: V.control.productId,
    });
    expect([200, 201]).toContain(okP.status);
    // The pending vendor's own owner and the platform owner can pin it.
    const ownPin = await req('POST', '/favorites', vendorOwner.token, {
      targetType: 'vendor',
      targetId: V.pending.vendorId,
    });
    expect([200, 201]).toContain(ownPin.status);
    const admPin = await req('POST', '/favorites', adminToken, {
      targetType: 'vendor',
      targetId: V.pending.vendorId,
    });
    expect([200, 201]).toContain(admPin.status);
  });

  it('favorites listMine hides a pin that later freezes, restores after unfreeze', async () => {
    const before = await req('GET', '/favorites', customer.token);
    expect(rows(before.body.vendors).map((x) => String(x.id))).toContain(
      V.control.vendorId,
    );
    await pg.query(`UPDATE vendors SET "activityFrozen" = true WHERE id = $1`, [
      V.control.vendorId,
    ]);
    try {
      const during = await req('GET', '/favorites', customer.token);
      expect(rows(during.body.vendors).map((x) => String(x.id))).not.toContain(
        V.control.vendorId,
      );
      expect(rows(during.body.products).map((x) => String(x.id))).not.toContain(
        V.control.productId,
      );
    } finally {
      await pg.query(
        `UPDATE vendors SET "activityFrozen" = false WHERE id = $1`,
        [V.control.vendorId],
      );
    }
    const after = await req('GET', '/favorites', customer.token);
    expect(rows(after.body.vendors).map((x) => String(x.id))).toContain(
      V.control.vendorId,
    );
  });

  it('suspended vendor oracle: guest read/search identical to nonexistent; owner/admin see it', async () => {
    const ghost = await req(
      'GET',
      '/vendors/99999999-9999-4999-8999-999999999999',
    );
    const susp = await req('GET', `/vendors/${V.suspended.vendorId}`);
    expect(susp.status).toBe(404);
    expect(String(susp.body.message)).toBe(String(ghost.body.message));
    const pend = await req('GET', `/vendors/${V.pending.vendorId}`);
    expect(pend.status).toBe(404);
    const search = await req(
      'GET',
      `/vendors?q=${encodeURIComponent(MARK + ' suspended')}`,
    );
    expect(rows(search.body).map((x) => String(x.id))).not.toContain(
      V.suspended.vendorId,
    );
    const adm = await req(
      'GET',
      `/vendors/${V.suspended.vendorId}`,
      adminToken,
    );
    expect(adm.status).toBe(200);
    const own = await req(
      'GET',
      `/vendors/${V.pending.vendorId}`,
      vendorOwner.token,
    );
    expect(own.status).toBe(200);
  });

  it('phone/owner-name privacy: guest phone null, customer sees business phone, owner phone not searchable by strangers', async () => {
    const guest = await req('GET', `/vendors/${V.control.vendorId}`);
    expect(guest.status).toBe(200);
    expect(guest.body.phone ?? null).toBeNull();
    // Owner name is documented storefront data (profession titles).
    expect(String(guest.body.ownerName)).toContain(OWNER_NAME);
    const cust = await req(
      'GET',
      `/vendors/${V.control.vendorId}`,
      customer.token,
    );
    expect(String(cust.body.phone)).toBe(BIZ_PHONE);
    // Stranger cannot confirm the owner's account phone by search.
    for (const token of [undefined, customer.token]) {
      const byOwnerPhone = await req(
        'GET',
        `/vendors?q=${OWNER_PHONE_Q}`,
        token,
      );
      expect(rows(byOwnerPhone.body).map((x) => String(x.id))).not.toContain(
        V.control.vendorId,
      );
    }
    // Business phone search works for a signed-in customer.
    const byBiz = await req('GET', `/vendors?q=${BIZ_PHONE}`, customer.token);
    expect(rows(byBiz.body).map((x) => String(x.id))).toContain(
      V.control.vendorId,
    );
  });

  it('banners: live banner behind 201 future banners is returned; expired/future hidden', async () => {
    await pg.query(
      `INSERT INTO banners (id, title, text, active, "sortOrder", "startsAt", "endsAt", "createdAt", "updatedAt")
       SELECT gen_random_uuid(), 'SFB22 future ' || g, 'x', true, -1000 + g,
              now() + interval '7 days', NULL, now(), now()
         FROM generate_series(1, 201) g`,
    );
    const live = await pg.query(
      `INSERT INTO banners (id, title, text, active, "sortOrder", "startsAt", "endsAt", "createdAt", "updatedAt")
       VALUES (gen_random_uuid(), 'SFB22 live', 'x', true, 9999,
               now() - interval '1 hour', now() + interval '1 hour', now(), now())
       RETURNING id`,
    );
    await pg.query(
      `INSERT INTO banners (id, title, text, active, "sortOrder", "startsAt", "endsAt", "createdAt", "updatedAt")
       VALUES (gen_random_uuid(), 'SFB22 expired', 'x', true, -2000,
               now() - interval '2 days', now() - interval '1 day', now(), now())`,
    );
    const r = await req('GET', '/banners');
    expect(r.status).toBe(200);
    const titles = rows(r.body).map((x) => String(x.title));
    expect(titles).toContain('SFB22 live');
    expect(titles).not.toContain('SFB22 expired');
    expect(titles.some((t) => t.startsWith('SFB22 future'))).toBe(false);
    expect(String(live.rows[0].id)).toBeTruthy();
  });
});
