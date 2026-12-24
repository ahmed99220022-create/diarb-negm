// Cluster B regression (2026-12-22): confirming a new vendor's first
// subscription receipt returned 500 after ~16s (lock timeout) on
// be1aa4d3 — the money door held the ambient transaction + audit-chain
// lock while onSubscriptionPaymentConfirmed opened a sibling
// transaction via withVendorTermsTx and waited on that same lock
// (self-deadlock, dynamic-mutations P1 fixed in ad561b89, which was
// not merged into be1aa4d3). This spec pins the whole confirm path:
// success activates once, re-confirm is a 409 with no second ledger
// effect, wrong amount and unknown receipt reference are refused.
const BASE = process.env.API_BASE || 'http://localhost:3000';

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

let seq = 0;
async function freshUser(): Promise<{
  id: string;
  phone: string;
  token: string;
}> {
  const phone = `010${String(Date.now()).slice(-8, -1)}${seq++ % 10}`;
  const reg = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'CbTest-Synth-2026',
    fullName: 'CB test user عام',
  });
  expect(reg.status).toBe(201);
  const ver = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: reg.body.code,
  });
  expect([200, 201]).toContain(ver.status);
  return {
    id: reg.body.id as string,
    phone,
    token: ver.body.token as string,
  };
}

describe('Cluster B — subscription receipt confirm (self-deadlock regression)', () => {
  let admin: string;
  let restCat: Row;

  beforeAll(async () => {
    const ownerPassword = process.env.OWNER_PASSWORD;
    if (!ownerPassword) throw new Error('OWNER_PASSWORD env var is required');
    const login = await req('POST', '/auth/login', undefined, {
      phone: '01000000000',
      password: ownerPassword,
    });
    expect([200, 201]).toContain(login.status);
    admin = login.body.token as string;
    const cats = await req('GET', '/categories');
    expect(cats.status).toBe(200);
    restCat = (cats.body as unknown as Row[]).find(
      (c) => c.slug === 'restaurants',
    ) as Row;
    expect(restCat).toBeTruthy();
  });

  async function makeSubVendor(): Promise<{
    id: string;
    ownerToken: string;
  }> {
    const owner = await freshUser();
    const pending = await req('POST', '/vendors', owner.token, {
      nameAr: `مطعم عنقود ب ${Date.now()}-${seq++}`,
      categoryId: restCat.id,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(pending.status);
    const approved = await req(
      'POST',
      `/vendors/${pending.body.id as string}/approve`,
      admin,
      {
        ownerId: owner.id,
        amountMonthly: 500,
        commissionPercent: 0,
        categoryId: restCat.id,
      },
    );
    expect([200, 201]).toContain(approved.status);
    const relogin = await req('POST', '/auth/login', undefined, {
      phone: owner.phone,
      password: 'CbTest-Synth-2026',
    });
    const ownerToken = relogin.body.token as string;
    const agreed = await req(
      'POST',
      `/subscriptions/vendor/${pending.body.id as string}/agree-terms`,
      ownerToken,
      {},
    );
    expect([200, 201]).toContain(agreed.status);
    return { id: pending.body.id as string, ownerToken };
  }

  it('confirm succeeds, activates once, re-confirm 409s without a second effect', async () => {
    const v = await makeSubVendor();
    const submitted = await req(
      'POST',
      `/subscriptions/vendor/${v.id}/submit-receipt`,
      v.ownerToken,
      { method: 'cash', amount: 500 },
    );
    expect([200, 201]).toContain(submitted.status);
    expect(submitted.body.status).toBe('pending');

    const confirmed = await req(
      'POST',
      `/subscriptions/receipts/${submitted.body.id as string}/confirm`,
      admin,
      { reason: 'تحقق' },
    );
    expect([200, 201]).toContain(confirmed.status);
    expect(confirmed.body.status).toBe('confirmed');

    const act = await req(
      'GET',
      `/subscriptions/vendor/${v.id}/activation`,
      v.ownerToken,
    );
    expect(act.status).toBe(200);
    expect(act.body.activationState).toBe('active');
    expect(act.body.powersOn).toBe(true);

    const again = await req(
      'POST',
      `/subscriptions/receipts/${submitted.body.id as string}/confirm`,
      admin,
      { reason: 'تحقق' },
    );
    expect(again.status).toBe(409);

    const view = await req('GET', `/subscriptions/vendor/${v.id}`, admin);
    expect(view.status).toBe(200);
    expect(view.body.status).toBe('paid');
  });

  it('wrong amount is refused and unknown receipt reference 404s', async () => {
    const v = await makeSubVendor();
    const wrong = await req(
      'POST',
      `/subscriptions/vendor/${v.id}/submit-receipt`,
      v.ownerToken,
      { method: 'cash', amount: 499 },
    );
    expect(wrong.status).toBe(400);

    const unknown = await req(
      'POST',
      '/subscriptions/receipts/00000000-0000-4000-8000-000000000001/confirm',
      admin,
      { reason: 'تحقق' },
    );
    expect(unknown.status).toBe(404);

    const malformed = await req(
      'POST',
      '/subscriptions/receipts/not-a-uuid/confirm',
      admin,
      { reason: 'تحقق' },
    );
    expect(malformed.status).toBe(404);
  });
});
